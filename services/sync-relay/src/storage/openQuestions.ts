import {
  OpenQuestion,
  PHONE_OPEN_QUESTIONS_MAX,
  type OpenQuestions,
} from "@dohc/workspace-contracts/phone-reads";
import { asRecord } from "@dohc/workspace-core";
import { isOwnAgentMessage } from "../chatMessageInterest";
import { decisionApplies } from "../shareFilter";
import { shownThreadPaths, threadPathsInTransaction } from "./accountFeed";
import type { StorageContext } from "./context";
import { earliestAppend } from "./objectIndex";
import type { SqliteDb } from "./types";
import { ownsWorkspace } from "./workspaceOwner";

/** The most decisions one read takes, across the account's workspaces: a question is one, and its answer another. */
export const OPEN_QUESTION_DECISIONS = 10_000;
/** The most open decisions one read looks up the message of, whoever asked. */
export const OPEN_QUESTION_LOOKUPS = 1_000;

/** A workspace's decisions, newest first. Without it, each read would walk the workspace's whole log. */
export function initializeOpenQuestionIndex(db: SqliteDb): void {
  db.exec(`CREATE INDEX IF NOT EXISTS idx_sync_relay_log_decisions
    ON sync_relay_log(workspace_id, relay_seq) WHERE op_kind = 'chat.decision.set'`);
}

interface Decision {
  threadId: string;
  messageId: string;
  open: boolean;
  atMs: number;
  originId: Buffer;
  originSeq: number;
}

function parsed(json: unknown): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(String(json)));
  } catch {
    return null;
  }
}

/** Whether `a` stands over `b`, by the order `apply_decision` compares (dohc-engine-sync's apply.rs). */
const standsOver = (a: Decision, b: Decision) =>
  (a.atMs - b.atMs ||
    Number(b.open) - Number(a.open) ||
    a.originId.compare(b.originId) ||
    a.originSeq - b.originSeq) > 0;

/**
 * The open questions this account's own agents asked, in the workspaces it owns that show on its phone and can open:
 * the last asked first, at most PHONE_OPEN_QUESTIONS_MAX, and `truncated` when there are more or it couldn't look
 * at every decision.
 *
 * It reads the relay's log alone, after the last restore as every copy does, so it opens no copy. A decision every
 * copy refuses counts for nothing. A deleted question's message is a tombstone, so it isn't found. A question someone
 * else or their agent asked, and one in a thread the phone's reads hide, are left out and don't count.
 */
export function listOpenQuestions(storage: StorageContext, userId: string): OpenQuestions {
  return storage.readTx(() => {
    const newest = `FROM sync_relay_log INDEXED BY idx_sync_relay_log_decisions
      WHERE workspace_id = ? AND relay_seq > ? AND op_kind = 'chat.decision.set'
      ORDER BY relay_seq DESC LIMIT ?`;
    const count = storage.db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 ${newest})`);
    const decisions = storage.db.prepare(`SELECT payload_json, origin_id, origin_seq ${newest}`);
    // Those with the fewest decisions first, so what they leave goes to the others and no one takes another's share.
    const workspaces = storage.db
      .prepare(
        `SELECT w.workspace_id, COALESCE(w.epoch_log_floor, 0) AS floor FROM sync_relay_workspaces w
         WHERE w.owner_user_id = ? AND w.replication_epoch IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM sync_relay_intake_scopes i WHERE i.workspace_id = w.workspace_id)
           AND NOT EXISTS (SELECT 1 FROM sync_relay_phone_hidden_workspaces h
             WHERE h.workspace_id = w.workspace_id AND h.owner_user_id = w.owner_user_id)`,
      )
      .all(userId)
      .map((row) => ({ workspaceId: String(row.workspace_id), floor: Number(row.floor) }))
      .filter(({ workspaceId }) => ownsWorkspace(storage, workspaceId, userId))
      .map((workspace) => ({
        ...workspace,
        rows: Number(
          count.get(workspace.workspaceId, workspace.floor, OPEN_QUESTION_DECISIONS + 1)?.n ?? 0,
        ),
      }))
      .sort((a, b) => a.rows - b.rows);

    const found: Array<{ question: OpenQuestion; relaySeq: number }> = [];
    let left = OPEN_QUESTION_DECISIONS;
    let lookups = OPEN_QUESTION_LOOKUPS;
    let truncated = false;
    for (const [index, { workspaceId, floor, rows }] of workspaces.entries()) {
      const share = Math.floor(left / (workspaces.length - index));
      left -= Math.min(rows, share);
      if (rows > share) truncated = true;
      const standing = new Map<string, Decision>();
      for (const row of decisions.iterate(workspaceId, floor, share)) {
        const payload = parsed(row.payload_json);
        if (!payload || !decisionApplies(payload)) continue;
        const decision: Decision = {
          threadId: payload.threadId,
          messageId: payload.messageId,
          open: payload.state === "open",
          atMs: payload.atMs,
          originId: Buffer.from(String(row.origin_id)),
          originSeq: Number(row.origin_seq),
        };
        const last = standing.get(decision.messageId);
        if (!last || standsOver(decision, last)) standing.set(decision.messageId, decision);
      }
      const threads = new Map<string, boolean>();
      for (const { open, threadId, messageId } of standing.values()) {
        if (!open) continue;
        if (lookups === 0) {
          truncated = true;
          break;
        }
        lookups -= 1;
        const row = earliestAppend(storage, workspaceId, threadId, messageId, floor);
        const message = parsed(row?.payload_json);
        if (
          !row ||
          !message ||
          !isOwnAgentMessage(
            {
              authorKind: String(message.authorKind),
              authorUserId: typeof message.authorUserId === "string" ? message.authorUserId : null,
            },
            userId,
          )
        )
          continue;
        let shown = threads.get(threadId);
        if (shown === undefined) {
          shown = shownThreadPaths(threadPathsInTransaction(storage, workspaceId, threadId, floor));
          threads.set(threadId, shown);
        }
        if (!shown) continue;
        // One the phone couldn't parse would lose it the whole list.
        const question = OpenQuestion.safeParse({
          workspaceId,
          threadId,
          messageId,
          askedAtMs: message.createdAtMs,
        });
        if (question.success)
          found.push({ question: question.data, relaySeq: Number(row.relay_seq) });
      }
    }
    found.sort((a, b) => b.relaySeq - a.relaySeq);
    return {
      questions: found.slice(0, PHONE_OPEN_QUESTIONS_MAX).map(({ question }) => question),
      truncated: truncated || found.length > PHONE_OPEN_QUESTIONS_MAX,
    };
  });
}
