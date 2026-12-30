import {
  OpenQuestion,
  PHONE_OPEN_QUESTIONS_MAX,
  type OpenQuestions,
} from "@dohc/workspace-contracts/phone-reads";
import { visibleSharePath, type ShareFileScope } from "@dohc/security-contract/share-selector";
import { asRecord } from "@dohc/workspace-core";
import { sha256Hex } from "@dohc/workspace-core/hash";
import { isCanvasLayoutPath } from "../canvasPaths";
import { isOwnAgentMessage } from "../chatMessageInterest";
import {
  isOwnerLogOrigin,
  LINK_CHAT_ORIGIN_PREFIX,
  SHARE_MEMBER_ORIGIN_PREFIX,
} from "../relayLogInputs";
import { decisionApplies, MAIN_VERSION_ID } from "../shareFilter";
import { shownThreadPaths, threadPathsInTransaction } from "./accountFeed";
import type { StorageContext } from "./context";
import { earliestAppend } from "./objectIndex";
import type { SqliteDb } from "./types";
import { ownsWorkspace } from "./workspaceOwner";
import { getEpochLogFloor } from "./workspaces";

/**
 * The most decisions one read takes, across the account's workspaces: a question is one, and its answer another. One
 * counts again for each further DECISION_BYTES it holds, which only a poll with long choices does.
 */
export const OPEN_QUESTION_DECISIONS = 10_000;
const DECISION_BYTES = 2_048;
/** The most open decisions one read looks up the message of, whoever asked, counted the same way. */
export const OPEN_QUESTION_LOOKUPS = 1_000;
const MESSAGE_BYTES = 16_384;
/** The allowance for one question's alert or one page of Room history, counted the same way. */
export const QUESTION_DECISIONS = 1_000;
// A local MCP question can attach 32 files. Bound the work separately from decisions
// so a page of attachments cannot crowd out the answer to a question.
const QUESTION_FILES = 32;
export const PAGE_ATTACHMENTS = 4 * QUESTION_FILES;

const cost = (json: unknown, bytes: number) => 1 + Math.floor(String(json).length / bytes);

/** A workspace's decisions, newest first. Without it, each read would walk the workspace's whole log. */
export function initializeOpenQuestionIndex(db: SqliteDb): void {
  db.exec(`CREATE INDEX IF NOT EXISTS idx_sync_relay_log_decisions
    ON sync_relay_log(workspace_id, relay_seq) WHERE op_kind = 'chat.decision.set'`);
  // One question's decisions, for its phone alert.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_sync_relay_log_decision_messages
    ON sync_relay_log(workspace_id, json_extract(payload_json, '$.messageId'),
      json_extract(payload_json, '$.threadId'), relay_seq)
    WHERE op_kind = 'chat.decision.set' AND json_valid(payload_json)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_sync_relay_question_files
    ON sync_relay_log(workspace_id, origin_id, json_extract(payload_json, '$.messageId'),
      json_extract(payload_json, '$.threadId'), relay_seq)
    WHERE op_kind = 'chat.attachment.add' AND json_valid(payload_json)`);
}

export interface Decision {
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

/**
 * Whether a copy takes a message with this payload, by its time and its body alone. The engine checks more
 * (`apply_message` in dohc-engine-sync's apply.rs): one it refuses for another reason can still be listed, and the
 * phone's read of its thread then doesn't show it.
 */
const copyTakes = (
  message: Record<string, unknown> | null,
): message is Record<string, unknown> & { createdAtMs: number } =>
  message !== null &&
  Number.isSafeInteger(message.createdAtMs) &&
  typeof message.body === "string" &&
  message.body.trim() !== "";

/** The decision a log row holds, or null for one every copy refuses. */
function readDecision(row: Record<string, unknown>): Decision | null {
  const payload = parsed(row.payload_json);
  if (!payload || !decisionApplies(payload)) return null;
  return {
    threadId: payload.threadId,
    messageId: payload.messageId,
    open: payload.state === "open",
    atMs: payload.atMs,
    originId: Buffer.from(String(row.origin_id)),
    originSeq: Number(row.origin_seq),
  };
}

/** Whether `a` stands over `b`, by the order `apply_decision` compares (dohc-engine-sync's apply.rs). */
export const standsOver = (a: Decision, b: Decision) =>
  (a.atMs - b.atMs ||
    Number(b.open) - Number(a.open) ||
    a.originId.compare(b.originId) ||
    a.originSeq - b.originSeq) > 0;

/**
 * SQL for whether `alert`, a phone's queued alert, is of a question its owner's own agent asked, answered or not. The
 * `+` drops a column's TEXT affinity, which would keep the index from finding the question.
 */
export const alertsOwnQuestion = (alert: string) =>
  `(${alert}.sender_key = 'user:' || ${alert}.account_user_id AND EXISTS (
    SELECT 1 FROM sync_relay_log q INDEXED BY idx_sync_relay_log_decision_messages
    WHERE q.workspace_id = ${alert}.workspace_id AND q.op_kind = 'chat.decision.set' AND json_valid(q.payload_json)
      AND json_extract(q.payload_json, '$.messageId') = +${alert}.message_id
      AND json_extract(q.payload_json, '$.threadId') = +${alert}.thread_id
      AND q.relay_seq > COALESCE((SELECT w.epoch_log_floor FROM sync_relay_workspaces w
        WHERE w.workspace_id = ${alert}.workspace_id), 0))
    AND EXISTS (SELECT 1 FROM sync_relay_log m WHERE m.relay_seq = ${alert}.relay_seq
      AND json_extract(m.payload_json, '$.authorKind') = 'agent'))`;

/**
 * Where the question this message asks stands in every copy, and whether it offers choices, or null when it asks none
 * in its thread. It reads the decisions since the last restore, as every copy does, wherever they sit beside the
 * message. Null too for one with more decisions than anyone's use makes, which then alerts as any other message does.
 */
export function readQuestion(
  storage: StorageContext,
  message: { workspaceId: string; threadId: string; messageId: string },
): { readonly open: boolean; readonly poll: boolean } | null {
  const winner = standingQuestion(
    storage,
    message,
    getEpochLogFloor(storage, message.workspaceId),
    {
      remaining: QUESTION_DECISIONS,
    },
  );
  if (!winner) return null;
  const options = winner.payload.options;
  return { open: winner.open, poll: Array.isArray(options) && options.length > 0 };
}

// A history page shares the same allowance across all its questions. Pick the winner across
// threads and origins before checking who may read it, just as the engine orders decisions by message.
function standingQuestion(
  storage: StorageContext,
  message: { workspaceId: string; threadId: string; messageId: string },
  floor: number,
  budget: { remaining: number },
) {
  let standing: Decision | null = null;
  let winner: Record<string, unknown> | null = null;
  for (const row of storage.db
    .prepare(
      `SELECT payload_json, origin_id, origin_seq FROM sync_relay_log INDEXED BY idx_sync_relay_log_decision_messages
       WHERE workspace_id = ? AND op_kind = 'chat.decision.set' AND json_valid(payload_json)
         AND json_extract(payload_json, '$.messageId') = ? AND relay_seq > ?`,
    )
    .iterate(message.workspaceId, message.messageId, floor)) {
    budget.remaining -= cost(row.payload_json, DECISION_BYTES);
    if (budget.remaining < 0) return null;
    const decision = readDecision(row);
    if (!decision || (standing && !standsOver(decision, standing))) continue;
    standing = decision;
    winner = row;
  }
  if (!winner || standing?.threadId !== message.threadId) return null;
  return { ...standing, payload: parsed(winner.payload_json)! };
}

type RoomQuestion = {
  workspaceId: string;
  threadId: string;
  messageId: string;
  relaySeq: number;
  createdAtMs: number;
  files: ShareFileScope;
};

// Match apply_attachment and attachment_id_for. A section has a different identity,
// but only its file can be followed to a current revision.
function attachedObject(p: Record<string, unknown> | null, q: RoomQuestion) {
  if (
    !p ||
    !q.messageId ||
    !q.threadId ||
    p.messageId !== q.messageId ||
    p.threadId !== q.threadId ||
    p.targetKind !== "file" ||
    p.createdAtMs !== q.createdAtMs
  )
    return;
  const { objectId, pathHint, headingText, headingAnchor, headingOccurrence } = p;
  if (
    typeof objectId !== "string" ||
    !objectId ||
    objectId.length > 200 ||
    !objectId.isWellFormed()
  )
    return;
  if (
    pathHint != null &&
    (typeof pathHint !== "string" || visibleSharePath(q.files, pathHint) !== pathHint)
  )
    return;
  let key = q.messageId + "file" + objectId;
  if (headingText != null || headingAnchor != null || headingOccurrence != null) {
    const heading = (value: unknown, max: number): value is string =>
      typeof value === "string" &&
      value.length > 0 &&
      value.length <= max &&
      value.isWellFormed() &&
      !/[\u0000-\u001f\u007f]/u.test(value);
    if (
      !heading(headingText, 300) ||
      !heading(headingAnchor, 400) ||
      typeof headingOccurrence !== "number" ||
      !Number.isSafeInteger(headingOccurrence) ||
      headingOccurrence < 0
    )
      return;
    key = [q.messageId, "file", objectId, headingAnchor, headingOccurrence].join("\0");
  }
  return sha256Hex(key) === p.attachmentId ? objectId : undefined;
}

function questionFiles(
  storage: StorageContext,
  q: RoomQuestion,
  originId: string,
  epochLogFloor: number,
  budget: { attachments: number },
) {
  if (budget.attachments <= 0) return;
  const { workspaceId, messageId, threadId } = q;
  const objects = new Set<string>();
  // The engine journals attachments with their message, from the same device.
  // Other writers' rows must not affect either the result or its budget.
  let count = 0;
  for (const row of storage.db
    .prepare(
      `SELECT CASE WHEN relay_admission IS NULL AND (settlement_admission_json IS NULL OR
              json_extract(settlement_admission_json, '$.status') IS NOT 'refused') THEN payload_json END AS payload_json
       FROM sync_relay_log INDEXED BY idx_sync_relay_question_files
       WHERE workspace_id = ? AND origin_id = ? AND op_kind = 'chat.attachment.add' AND json_valid(payload_json)
         AND json_extract(payload_json, '$.messageId') = ? AND json_extract(payload_json, '$.threadId') = ?
         AND relay_seq > ? ORDER BY relay_seq LIMIT ?`,
    )
    .iterate(workspaceId, originId, messageId, threadId, epochLogFloor, QUESTION_FILES + 1)) {
    budget.attachments -= cost(row.payload_json, DECISION_BYTES);
    if (budget.attachments < 0 || ++count > QUESTION_FILES) return;
    const objectId = attachedObject(parsed(row.payload_json), q);
    if (objectId) objects.add(objectId);
  }
  const files = [];
  for (const objectId of objects) {
    // Bound the raw history too. currentObjectFile skips refused changes before
    // counting its 32 moments, and a long run of refusals can hide the last known file.
    const earlier = storage.db
      .prepare(
        `SELECT relay_seq FROM sync_relay_object_moments INDEXED BY idx_sync_relay_object_moments_latest
       WHERE workspace_id = ? AND version_id = ? AND object_id = ? AND relay_seq > ?
       ORDER BY relay_seq DESC LIMIT 1 OFFSET 32`,
      )
      .get(workspaceId, MAIN_VERSION_ID, objectId, epochLogFloor);
    const current = storage.currentObjectFile({
      workspaceId,
      versionId: MAIN_VERSION_ID,
      objectId,
      inPlace: true,
      epochLogFloor: earlier ? Number(earlier.relay_seq) : epochLogFloor,
    });
    if (!current || current === "reset") continue;
    const { path, blobSha256 } = current;
    if (
      visibleSharePath(q.files, path) !== path ||
      isCanvasLayoutPath(path) ||
      storage.isLayoutRevision(workspaceId, objectId, blobSha256)
    )
      continue;
    if (storage.missingBlobs(workspaceId, [blobSha256]).length) continue;
    files.push({ path, blobSha256 });
  }
  return files.length ? files : undefined;
}

function roomAppend(row: Record<string, unknown>) {
  return {
    relaySeq: Number(row.relay_seq),
    originId: String(row.origin_id),
    opKind: "chat.message.append",
    payloadJson: String(row.payload_json),
  };
}

// Bound raw candidates before checking admission. Two appends since the last
// restore make the ID ambiguous, even if only one made it onto the current page.
export function roomReplyEndpoint(
  storage: StorageContext,
  input: { workspaceId: string; threadId: string; messageId: string; floor: number },
  budget: { bytes: number },
) {
  const { workspaceId, threadId, messageId, floor } = input;
  if (storage.messageDeleted(workspaceId, threadId, messageId)) return null;
  const rows = storage.db
    .prepare(
      `SELECT origin_id, octet_length(payload_json) AS bytes
       FROM sync_relay_log INDEXED BY idx_push_message_identity
       WHERE workspace_id = ? AND json_extract(payload_json, '$.threadId') = ?
         AND json_extract(payload_json, '$.messageId') = ? AND relay_seq > ?
         AND op_kind = 'chat.message.append' AND json_valid(payload_json) LIMIT 2`,
    )
    .all(workspaceId, threadId, messageId, floor);
  if (rows.length !== 1) return null;
  // A former guest's message must not spend the page's allowance for the owner's replies.
  const origin = String(rows[0]!.origin_id);
  if (origin.startsWith(SHARE_MEMBER_ORIGIN_PREFIX) || origin.startsWith(LINK_CHAT_ORIGIN_PREFIX))
    return null;
  const bytes = Number(rows[0]!.bytes);
  if (bytes > budget.bytes) return null;
  budget.bytes -= bytes;
  const row = earliestAppend(storage, workspaceId, threadId, messageId, floor);
  return row ? roomAppend(row) : null;
}

// Only for an already readable owner message in a private Room. A message ID can reappear
// after restore, so bind both ends to the current log, including the exact sequence to read.
export function roomDecision(
  storage: StorageContext,
  message: RoomQuestion,
  budget: { remaining: number; attachments: number },
) {
  const { workspaceId, threadId, messageId, relaySeq } = message;
  const floor = getEpochLogFloor(storage, workspaceId);
  if (relaySeq <= floor) return null;
  const decision = standingQuestion(storage, message, floor, budget);
  if (!decision || !isOwnerLogOrigin(decision.originId.toString())) return null;
  const current = (id: string) => {
    if (storage.messageDeleted(workspaceId, threadId, id)) return null;
    const row = earliestAppend(storage, workspaceId, threadId, id, floor);
    if (!row) return null;
    budget.remaining -= cost(row.payload_json, DECISION_BYTES);
    if (budget.remaining < 0) return null;
    return roomAppend(row);
  };
  const question = current(messageId);
  if (question?.relaySeq !== relaySeq || !isOwnerLogOrigin(question.originId)) return null;
  const { options, chosenOption, resolvedByMessageId } = decision.payload;
  return {
    currentFiles: questionFiles(storage, message, question.originId, floor, budget),
    decisionState: decision.open ? ("open" as const) : ("resolved" as const),
    options: Array.isArray(options) ? (options as string[]) : [],
    chosenOption: typeof chosenOption === "string" ? chosenOption : undefined,
    answer:
      typeof resolvedByMessageId === "string" && resolvedByMessageId !== messageId
        ? current(resolvedByMessageId)
        : null,
  };
}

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
      .filter(({ workspaceId }) => ownsWorkspace(storage, workspaceId, userId));
    const even = Math.ceil(OPEN_QUESTION_DECISIONS / Math.max(1, workspaces.length));
    let truncated = false;

    const standing = shared(
      OPEN_QUESTION_DECISIONS,
      // Counted no further than an even share, so the counting is bounded too.
      workspaces.map((workspace) => ({
        ...workspace,
        size: Number(count.get(workspace.workspaceId, workspace.floor, even)?.n ?? 0),
      })),
      ({ workspaceId, floor, size }, share) => {
        const latest = new Map<string, Decision>();
        let used = 0;
        if (share === 0 && size > 0) truncated = true;
        for (const row of share === 0 ? [] : decisions.iterate(workspaceId, floor, share + 1)) {
          used += cost(row.payload_json, DECISION_BYTES);
          if (used > share) {
            truncated = true;
            break;
          }
          const decision = readDecision(row);
          if (!decision) continue;
          const last = latest.get(decision.messageId);
          if (!last || standsOver(decision, last)) latest.set(decision.messageId, decision);
        }
        const open = [...latest.values()].filter((decision) => decision.open);
        return { used, value: { workspaceId, floor, open, size: open.length } };
      },
    );

    const found = shared(OPEN_QUESTION_LOOKUPS, standing, ({ workspaceId, floor, open }, share) => {
      const questions: Array<{ question: OpenQuestion; relaySeq: number }> = [];
      const threads = new Map<string, boolean>();
      let used = 0;
      for (const { threadId, messageId } of open) {
        if (used >= share) {
          truncated = true;
          break;
        }
        // The first append a copy takes is the message. One it refuses can come before it.
        let row = earliestAppend(storage, workspaceId, threadId, messageId, floor);
        used += cost(row?.payload_json, MESSAGE_BYTES);
        let message = parsed(row?.payload_json);
        while (row && used < share && !copyTakes(message)) {
          row = earliestAppend(storage, workspaceId, threadId, messageId, Number(row.relay_seq));
          used += cost(row?.payload_json, MESSAGE_BYTES);
          message = parsed(row?.payload_json);
        }
        if (!row) continue;
        // It ran out before it found the message, whoever wrote the ones it read.
        if (!copyTakes(message)) {
          truncated = true;
          break;
        }
        const { authorKind, authorUserId, createdAtMs: askedAtMs } = message;
        if (
          typeof authorKind !== "string" ||
          typeof authorUserId !== "string" ||
          !isOwnAgentMessage({ authorKind, authorUserId }, userId)
        )
          continue;
        let shown = threads.get(threadId);
        if (shown === undefined) {
          shown = shownThreadPaths(threadPathsInTransaction(storage, workspaceId, threadId, floor));
          threads.set(threadId, shown);
        }
        if (!shown) continue;
        // One the phone couldn't parse would lose it the whole list, and is one more than the list holds.
        const question = OpenQuestion.safeParse({ workspaceId, threadId, messageId, askedAtMs });
        if (question.success)
          questions.push({ question: question.data, relaySeq: Number(row.relay_seq) });
        else truncated = true;
      }
      return { used, value: questions };
    }).flat();

    found.sort((a, b) => b.relaySeq - a.relaySeq);
    return {
      questions: found.slice(0, PHONE_OPEN_QUESTIONS_MAX).map(({ question }) => question),
      truncated: truncated || found.length > PHONE_OPEN_QUESTIONS_MAX,
    };
  });
}

/**
 * Runs `take` for each workspace with its share of `budget`, the smallest first. What one leaves goes to the rest, so
 * a full workspace never takes from another.
 */
function shared<Workspace extends { size: number }, Value>(
  budget: number,
  workspaces: readonly Workspace[],
  take: (workspace: Workspace, share: number) => { used: number; value: Value },
): Value[] {
  let left = budget;
  return workspaces
    .toSorted((a, b) => a.size - b.size)
    .map((workspace, index) => {
      const share = Math.floor(left / (workspaces.length - index));
      const { used, value } = take(workspace, share);
      left = Math.max(0, left - used);
      return value;
    });
}
