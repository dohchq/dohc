import { createHash } from "node:crypto";
import type { JsonValue } from "@dohc/workspace-engine-client";
import { stableJsonStringify } from "../canonicalJson";
import {
  applyOperationWakesInTransaction,
  retryUsesOperationIdInTransaction,
  type OperationWakeChange,
} from "./chatWakes";
import type { StorageContext } from "./context";
import { rowToLogRow } from "./rows";
import type { SqliteDb, SyncRelayLogRow } from "./types";

export const ACCOUNT_OPERATIONS = "sync_relay_account_operations";
const WORKSPACE_DELETED = "sync_relay_account_operations_workspace_deleted";
const IDENTITY_ENDED = "sync_relay_account_operations_identity_ended";
export const UNFINISHED_INDEX = "idx_sync_relay_account_operations_unfinished";
// A row still to finish. Queries for such rows repeat these terms exactly, so SQLite uses the partial index.
const UNFINISHED = "stage NOT IN ('saved', 'refused') AND command_json IS NOT NULL";
const MARKER = "account-operations-v1";

const SCHEMA = {
  [ACCOUNT_OPERATIONS]: `CREATE TABLE sync_relay_account_operations (
  account_id TEXT NOT NULL CHECK (length(account_id) BETWEEN 1 AND 256),
  operation_id TEXT NOT NULL CHECK (length(operation_id) BETWEEN 1 AND 128),
  binding_hash TEXT NOT NULL CHECK (length(binding_hash) = 64 AND binding_hash NOT GLOB '*[^0-9a-f]*'),
  stage TEXT NOT NULL CHECK (stage IN ('recorded', 'reply-written', 'answer-written', 'publishing', 'saved', 'stalled', 'refused')),
  workspace_id TEXT,
  incarnation INTEGER CHECK (incarnation IS NULL OR incarnation BETWEEN 1 AND 9007199254740991),
  replication_epoch TEXT,
  stream_identity TEXT,
  operation TEXT CHECK (operation IS NULL OR length(operation) BETWEEN 1 AND 64),
  command_json TEXT CHECK (command_json IS NULL OR json_valid(command_json)),
  message_state TEXT CHECK (message_state IS NULL OR message_state IN ('pending', 'published')),
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  active_until_ms INTEGER CHECK (active_until_ms IS NULL OR active_until_ms BETWEEN 0 AND 9007199254740991),
  created_at_ms INTEGER CHECK (created_at_ms IS NULL OR created_at_ms BETWEEN 0 AND 9007199254740991),
  updated_at_ms INTEGER CHECK (updated_at_ms IS NULL OR updated_at_ms BETWEEN created_at_ms AND 9007199254740991),
  settled_at_ms INTEGER CHECK (settled_at_ms IS NULL OR settled_at_ms BETWEEN created_at_ms AND 9007199254740991),
  log_floor INTEGER CHECK (log_floor IS NULL OR log_floor BETWEEN 0 AND 9007199254740991),
  log_ceiling INTEGER CHECK (log_ceiling IS NULL OR log_ceiling BETWEEN log_floor AND 9007199254740991),
  PRIMARY KEY (account_id, operation_id),
  CHECK (CASE WHEN command_json IS NULL
    THEN stage IN ('saved', 'refused') AND workspace_id IS NULL AND incarnation IS NULL AND replication_epoch IS NULL
      AND stream_identity IS NULL AND operation IS NULL AND message_state IS NULL AND result_json IS NULL
      AND active_until_ms IS NULL AND created_at_ms IS NULL AND updated_at_ms IS NULL AND settled_at_ms IS NULL
      AND log_floor IS NULL AND log_ceiling IS NULL
    ELSE workspace_id IS NOT NULL AND incarnation IS NOT NULL AND replication_epoch IS NOT NULL
      AND stream_identity IS NOT NULL AND operation IS NOT NULL AND active_until_ms IS NOT NULL
      AND created_at_ms IS NOT NULL AND updated_at_ms IS NOT NULL AND log_floor IS NOT NULL
      AND (stage IN ('saved', 'refused')) = (settled_at_ms IS NOT NULL) END)
) STRICT`,
  idx_sync_relay_account_operations_workspace: `CREATE INDEX idx_sync_relay_account_operations_workspace
  ON sync_relay_account_operations(workspace_id, incarnation)`,
  idx_sync_relay_account_operations_settled: `CREATE INDEX idx_sync_relay_account_operations_settled
  ON sync_relay_account_operations(settled_at_ms) WHERE settled_at_ms IS NOT NULL`,
  // Each pass asks for the unfinished writes; this keeps settled rows and tombstones out of that read.
  [UNFINISHED_INDEX]: `CREATE INDEX idx_sync_relay_account_operations_unfinished
  ON sync_relay_account_operations(workspace_id, incarnation) WHERE ${UNFINISHED}`,
  // A deleted workspace can never publish, so its unfinished rows end refused.
  [WORKSPACE_DELETED]: `CREATE TRIGGER sync_relay_account_operations_workspace_deleted
  AFTER DELETE ON sync_relay_workspaces BEGIN
  UPDATE sync_relay_account_operations SET ${tombstone("CASE WHEN stage IN ('saved', 'refused') THEN stage ELSE 'refused' END")}
  WHERE workspace_id = OLD.workspace_id; END`,
  // The relay log's head when a workspace's identity moves on ends the rows the old identity's writes can be.
  [IDENTITY_ENDED]: `CREATE TRIGGER sync_relay_account_operations_identity_ended
  AFTER UPDATE OF replication_epoch, stream_identity ON sync_relay_workspaces
  WHEN OLD.replication_epoch IS NOT NEW.replication_epoch OR OLD.stream_identity IS NOT NEW.stream_identity BEGIN
  UPDATE sync_relay_account_operations SET log_ceiling = (SELECT COALESCE(MAX(relay_seq), 0) FROM sync_relay_log WHERE workspace_id = OLD.workspace_id)
  WHERE workspace_id = OLD.workspace_id AND replication_epoch = OLD.replication_epoch AND stream_identity = OLD.stream_identity
    AND command_json IS NOT NULL AND log_ceiling IS NULL; END`,
} as const;

function tombstone(stage: string): string {
  return `stage = ${stage}, workspace_id = NULL, incarnation = NULL, replication_epoch = NULL, stream_identity = NULL,
    operation = NULL, command_json = NULL, message_state = NULL, result_json = NULL, active_until_ms = NULL,
    created_at_ms = NULL, updated_at_ms = NULL, settled_at_ms = NULL, log_floor = NULL, log_ceiling = NULL`;
}

const normalize = (sql: string) => sql.trim().replace(/;$/u, "").replace(/\s+/gu, " ");

function assertSchema(db: SqliteDb): void {
  const objects = db
    .prepare(
      "SELECT name, sql FROM sqlite_schema WHERE (tbl_name = ? OR name IN (?, ?)) AND sql IS NOT NULL ORDER BY name",
    )
    .all(ACCOUNT_OPERATIONS, WORKSPACE_DELETED, IDENTITY_ENDED);
  const expected = Object.keys(SCHEMA).sort();
  const schema: Record<string, string> = SCHEMA;
  if (
    objects.length !== expected.length ||
    objects.some(
      (row, index) =>
        row.name !== expected[index] ||
        typeof row.sql !== "string" ||
        normalize(row.sql) !== normalize(schema[row.name as string]!),
    )
  ) {
    throw new Error("account operation schema is missing or damaged");
  }
}

export function initializeOperationRecordSchema(db: SqliteDb): void {
  if (db.prepare("SELECT 1 FROM sync_relay_migrations WHERE migration_id = ?").get(MARKER)) {
    assertSchema(db);
    return;
  }
  const names = Object.keys(SCHEMA);
  if (
    db
      .prepare(`SELECT 1 FROM sqlite_schema WHERE name IN (${names.map(() => "?").join(", ")})`)
      .get(...names)
  ) {
    throw new Error("unmarked account operation schema already exists");
  }
  for (const sql of Object.values(SCHEMA)) db.exec(sql);
  assertSchema(db);
  db.prepare("INSERT INTO sync_relay_migrations (migration_id, completed_at_ms) VALUES (?, ?)").run(
    MARKER,
    Date.now(),
  );
}

// The end of active publication attempts, after which an unfinished row is stalled.
export const OPERATION_ACTIVE_MS = 24 * 60 * 60 * 1000;
// How long a settled row keeps its command and result before it becomes a tombstone.
export const OPERATION_KEEP_SETTLED_MS = 30 * 24 * 60 * 60 * 1000;
// How long after its active time an unfinished row may stay unknown. Then its copy's folder settles and goes, so the
// row ends saved or refused and its text follows the settled rows' retention. Counted from the stored active time,
// which no later update moves.
export const OPERATION_STALLED_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
// The most rows one call turns into tombstones; the caller repeats until fewer come back.
export const OPERATION_TOMBSTONE_BATCH = 1_000;

export type OperationStage =
  | "recorded"
  | "reply-written"
  | "answer-written"
  | "publishing"
  | "saved"
  | "stalled"
  | "refused";
export type OperationMessageState = "pending" | "published";

// A stage moves only forward along this order. `saved` and `refused` are final.
const STAGE_ORDER: Record<OperationStage, number> = {
  recorded: 0,
  "reply-written": 1,
  "answer-written": 2,
  publishing: 3,
  stalled: 4,
  saved: 5,
  refused: 5,
};
const isFinal = (stage: OperationStage) => stage === "saved" || stage === "refused";

/** What a retry must repeat exactly to be the same write. */
export interface OperationBinding {
  workspaceId: string;
  operation: string;
  /** The operation's canonical arguments. */
  args: JsonValue;
}

export interface OperationRecord {
  accountId: string;
  operationId: string;
  workspaceId: string;
  /** The copy's incarnation, epoch, and stream when the write was recorded. */
  incarnation: number;
  replicationEpoch: string;
  streamIdentity: string;
  operation: string;
  bindingHash: string;
  command: JsonValue;
  stage: OperationStage;
  /** Null for an operation that writes no message. */
  messageState: OperationMessageState | null;
  result: JsonValue | null;
  activeUntilMs: number;
  createdAtMs: number;
  updatedAtMs: number;
  settledAtMs: number | null;
}

export type OperationLookup =
  | { kind: "absent" }
  | { kind: "found"; record: OperationRecord }
  /** The key was used for a different write. */
  | { kind: "mismatch" }
  /** The write settled long ago and only its tombstone is left. */
  | { kind: "too-old" };

export type OperationClaim =
  | { kind: "recorded"; record: OperationRecord }
  | Exclude<OperationLookup, { kind: "absent" }>
  /** The key is new and the account doesn't own the workspace, so nothing was written. */
  | { kind: "not-owner" };

export interface RecordOperationInput {
  /** From the session, never from the request. */
  accountId: string;
  operationId: string;
  binding: OperationBinding;
  incarnation: number;
  replicationEpoch: string;
  streamIdentity: string;
  /** Resolved targets, derived IDs, and the author snapshot. */
  command: JsonValue;
  writesMessage: boolean;
  nowMs: number;
}

export interface AdvanceOperationInput {
  accountId: string;
  operationId: string;
  /** Omitted, the stage stays as it is. */
  stage?: OperationStage;
  message?: "published";
  result?: JsonValue;
  /** What the verdict does to the operation's chat wakes, applied in the same transaction when the row moves. */
  wakes?: OperationWakeChange;
  nowMs: number;
}

function bindingHash(binding: OperationBinding): string {
  return createHash("sha256")
    .update(stableJsonStringify([binding.workspaceId, binding.operation, binding.args]))
    .digest("hex");
}

const parse = (value: unknown) => JSON.parse(String(value)) as JsonValue;
const nullableNumber = (value: unknown) => (value === null ? null : Number(value));

function recordOf(row: Record<string, unknown>): OperationRecord {
  return {
    accountId: String(row.account_id),
    operationId: String(row.operation_id),
    workspaceId: String(row.workspace_id),
    incarnation: Number(row.incarnation),
    replicationEpoch: String(row.replication_epoch),
    streamIdentity: String(row.stream_identity),
    operation: String(row.operation),
    bindingHash: String(row.binding_hash),
    command: parse(row.command_json),
    stage: String(row.stage) as OperationStage,
    messageState:
      row.message_state === null ? null : (String(row.message_state) as OperationMessageState),
    result: row.result_json === null ? null : parse(row.result_json),
    activeUntilMs: Number(row.active_until_ms),
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
    settledAtMs: nullableNumber(row.settled_at_ms),
  };
}

function readRow(
  storage: StorageContext,
  accountId: string,
  operationId: string,
): Record<string, unknown> | undefined {
  return storage.db
    .prepare(
      "SELECT * FROM sync_relay_account_operations WHERE account_id = ? AND operation_id = ?",
    )
    .get(accountId, operationId);
}

function classify(row: Record<string, unknown> | undefined, hash: string): OperationLookup {
  if (!row) return { kind: "absent" };
  if (row.binding_hash !== hash) return { kind: "mismatch" };
  if (row.command_json === null) return { kind: "too-old" };
  return { kind: "found", record: recordOf(row) };
}

/** Answers a retry from its record, without writing. */
export function lookupOperation(
  storage: StorageContext,
  input: { accountId: string; operationId: string; binding: OperationBinding },
): OperationLookup {
  return storage.readTx(() =>
    classify(readRow(storage, input.accountId, input.operationId), bindingHash(input.binding)),
  );
}

/** A skipped operation has no command to publish. Keep only its key and binding, as for a settled write. */
export function recordNoChange(
  storage: StorageContext,
  input: Parameters<typeof lookupOperation>[1],
): boolean {
  const { accountId, operationId, binding } = input;
  const hash = bindingHash(binding);
  return storage.tx(() => {
    if (!storage.workspaces.isOwnedBy(binding.workspaceId, accountId)) return false;
    const prior = readRow(storage, accountId, operationId);
    if (prior) return prior.stage === "saved" && prior.binding_hash === hash;
    if (retryUsesOperationIdInTransaction(storage, accountId, operationId)) return false;
    storage.db
      .prepare(
        `INSERT INTO sync_relay_account_operations (account_id, operation_id, binding_hash, stage)
       VALUES (?, ?, ?, 'saved')`,
      )
      .run(accountId, operationId, hash);
    return true;
  });
}

/**
 * Records a write before the engine is asked to change anything. The primary
 * key admits one row per key: a request that finds one already answers from
 * it, and writes nothing. A new row needs the account to own the workspace in
 * the same transaction, so a write that arrives after its workspace was
 * deleted leaves nothing behind.
 */
export function recordOperation(
  storage: StorageContext,
  input: RecordOperationInput,
): OperationClaim {
  const hash = bindingHash(input.binding);
  return storage.tx(() => {
    const inserted = storage.db
      .prepare(
        `INSERT INTO sync_relay_account_operations (account_id, operation_id, binding_hash, stage, workspace_id, incarnation,
         replication_epoch, stream_identity, operation, command_json, message_state, result_json, active_until_ms,
         created_at_ms, updated_at_ms, settled_at_ms, log_floor, log_ceiling)
       SELECT ?, ?, ?, 'recorded', ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL,
         (SELECT COALESCE(MAX(relay_seq), 0) FROM sync_relay_log WHERE workspace_id = ?), NULL
       WHERE EXISTS (SELECT 1 FROM sync_relay_workspaces WHERE workspace_id = ? AND owner_user_id = ?)
         AND NOT EXISTS (SELECT 1 FROM sync_relay_chat_wake_retries WHERE account_id = ? AND operation_id = ?)
       ON CONFLICT (account_id, operation_id) DO NOTHING`,
      )
      .run(
        input.accountId,
        input.operationId,
        hash,
        input.binding.workspaceId,
        input.incarnation,
        input.replicationEpoch,
        input.streamIdentity,
        input.binding.operation,
        JSON.stringify(input.command),
        input.writesMessage ? "pending" : null,
        input.nowMs + OPERATION_ACTIVE_MS,
        input.nowMs,
        input.nowMs,
        input.binding.workspaceId,
        input.binding.workspaceId,
        input.accountId,
        input.accountId,
        input.operationId,
      );
    const row = readRow(storage, input.accountId, input.operationId);
    if (Number(inserted.changes) === 1) return { kind: "recorded", record: recordOf(row!) };
    const found = classify(row, hash);
    if (found.kind !== "absent") return found;
    // A wake's Try again used the key, so it names another write.
    return retryUsesOperationIdInTransaction(storage, input.accountId, input.operationId)
      ? { kind: "mismatch" }
      : { kind: "not-owner" };
  });
}

/**
 * Moves a write's stage forward, marks its message published, or stores its
 * result, with or without a new stage. A stage never moves back and a final
 * stage never changes, so a late or repeated call leaves the row as it is
 * and writes nothing. Returns the row after the call and whether it
 * changed, or null when only a tombstone or nothing is left.
 */
export function advanceOperation(
  storage: StorageContext,
  input: AdvanceOperationInput,
): { moved: boolean; record: OperationRecord } | null {
  return storage.tx(() => {
    const row = readRow(storage, input.accountId, input.operationId);
    if (!row || row.command_json === null) return null;
    const record = recordOf(row);
    if (input.message !== undefined && record.messageState === null) {
      throw new Error("This operation writes no message.");
    }
    const stage = input.stage ?? record.stage;
    if (isFinal(record.stage) || STAGE_ORDER[stage] < STAGE_ORDER[record.stage])
      return { moved: false, record };
    const messageState = input.message ?? record.messageState;
    const resultJson = input.result === undefined ? row.result_json : JSON.stringify(input.result);
    if (
      stage === record.stage &&
      messageState === record.messageState &&
      resultJson === row.result_json
    ) {
      return { moved: false, record };
    }
    storage.db
      .prepare(
        `UPDATE sync_relay_account_operations SET stage = ?, message_state = ?, result_json = ?, updated_at_ms = ?, settled_at_ms = ?
       WHERE account_id = ? AND operation_id = ?`,
      )
      .run(
        stage,
        messageState,
        resultJson,
        Math.max(input.nowMs, record.createdAtMs),
        isFinal(stage) ? Math.max(input.nowMs, record.createdAtMs) : null,
        input.accountId,
        input.operationId,
      );
    if (input.wakes !== undefined) {
      applyOperationWakesInTransaction(
        storage,
        {
          accountId: input.accountId,
          operationId: input.operationId,
          workspaceId: record.workspaceId,
          messagePublished: messageState === "published",
        },
        input.wakes,
        input.nowMs,
      );
    }
    return { moved: true, record: recordOf(readRow(storage, input.accountId, input.operationId)!) };
  });
}

/** The read of a copy's unfinished writes, as `listUnfinishedOperations` runs it. */
export const UNFINISHED_OPERATIONS_SQL = `SELECT * FROM sync_relay_account_operations
     WHERE workspace_id = ? AND (? IS NULL OR incarnation = ?) AND ${UNFINISHED}
     ORDER BY created_at_ms, account_id, operation_id`;

/** The writes still to finish on one copy, or on every copy of the workspace, oldest first, including stalled ones. */
export function listUnfinishedOperations(
  storage: StorageContext,
  input: { workspaceId: string; incarnation?: number },
): OperationRecord[] {
  const incarnation = input.incarnation ?? null;
  return storage.readTx(() =>
    storage.db
      .prepare(UNFINISHED_OPERATIONS_SQL)
      .all(input.workspaceId, incarnation, incarnation)
      .map(recordOf),
  );
}

/** Each copy, by workspace and incarnation, that holds writes still to finish. */
export function listUnfinishedOperationCopies(
  storage: StorageContext,
): Array<{ workspaceId: string; incarnation: number }> {
  return storage.readTx(() =>
    storage.db
      .prepare(
        `SELECT DISTINCT workspace_id, incarnation FROM sync_relay_account_operations
     WHERE ${UNFINISHED} ORDER BY workspace_id, incarnation`,
      )
      .all()
      .map((row) => ({
        workspaceId: String(row.workspace_id),
        incarnation: Number(row.incarnation),
      })),
  );
}

/** Each workspace with writes still to finish, with the earliest end of their active time. */
export function unfinishedOperationActiveEnds(
  storage: StorageContext,
): Array<{ workspaceId: string; activeUntilMs: number }> {
  return storage.readTx(() =>
    storage.db
      .prepare(
        `SELECT workspace_id, MIN(active_until_ms) AS active_until_ms FROM sync_relay_account_operations
     WHERE ${UNFINISHED} GROUP BY workspace_id ORDER BY workspace_id`,
      )
      .all()
      .map((row) => ({
        workspaceId: String(row.workspace_id),
        activeUntilMs: Number(row.active_until_ms),
      })),
  );
}

/**
 * The copies whose unfinished writes may still publish, oldest write first:
 * the workspace's owner, epoch, and stream, and the copy's owner, epoch,
 * stream, and incarnation, are still those each write was recorded under,
 * and the workspace shows on that owner's phone. Runs inside the caller's
 * transaction. The caller also leaves out fenced accounts and deleted
 * workspaces, which SQL can't name.
 */
export function publishingCopiesInTransaction(storage: StorageContext): PublishingCopy[] {
  return storage.db
    .prepare(
      `SELECT o.workspace_id, o.account_id, MIN(o.created_at_ms) AS since, MAX(o.stage <> 'stalled') AS active
     FROM sync_relay_account_operations o
     JOIN sync_relay_automation_workspaces a ON a.workspace_id = o.workspace_id AND a.incarnation = o.incarnation
       AND a.owner_user_id = o.account_id AND a.replication_epoch = o.replication_epoch AND a.stream_identity = o.stream_identity
     JOIN sync_relay_workspaces w ON w.workspace_id = o.workspace_id AND w.owner_user_id = o.account_id
       AND w.replication_epoch = o.replication_epoch AND w.stream_identity = o.stream_identity
     WHERE o.stage NOT IN ('saved', 'refused') AND o.command_json IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM sync_relay_phone_hidden_workspaces h
         WHERE h.workspace_id = o.workspace_id AND h.owner_user_id = o.account_id)
     GROUP BY o.workspace_id, o.account_id ORDER BY active DESC, since, o.workspace_id`,
    )
    .all()
    .map((row) => ({
      workspaceId: String(row.workspace_id),
      ownerUserId: String(row.account_id),
      active: Number(row.active) === 1,
    }));
}

/** A copy whose phone writes may still publish. `active` while one of them isn't stalled. */
export interface PublishingCopy {
  workspaceId: string;
  ownerUserId: string;
  active: boolean;
}

/**
 * The relay's row at a write's coordinate, only if it lies in the relay log
 * rows the write's own identity could have made: after the log's head when
 * the write was recorded, and while the workspace still had the epoch and
 * stream the write was recorded under. Null otherwise.
 */
export function operationLogRow(
  storage: StorageContext,
  input: {
    accountId: string;
    operationId: string;
    workspaceId: string;
    replicationEpoch: string;
    streamIdentity: string;
    originId: string;
    originSeq: number;
  },
): SyncRelayLogRow | null {
  return storage.readTx(() => {
    const row = storage.db
      .prepare(
        `SELECT l.workspace_id, l.origin_id, l.origin_seq, l.op_kind, l.payload_json, l.recorded_at_ms, l.relay_seq,
         l.admitted_author_snapshot_json, l.settlement_admission_json, l.relay_admission
       FROM sync_relay_account_operations o
       JOIN sync_relay_log l ON l.workspace_id = o.workspace_id AND l.origin_id = ? AND l.origin_seq = ?
       JOIN sync_relay_workspaces w ON w.workspace_id = o.workspace_id
       WHERE o.account_id = ? AND o.operation_id = ? AND o.workspace_id = ? AND o.command_json IS NOT NULL
         AND o.replication_epoch = ? AND o.stream_identity = ? AND l.relay_seq > o.log_floor
         AND CASE WHEN o.log_ceiling IS NULL
           THEN w.replication_epoch = o.replication_epoch AND w.stream_identity = o.stream_identity
             AND l.relay_seq > COALESCE(w.epoch_log_floor, 0)
           ELSE l.relay_seq <= o.log_ceiling END`,
      )
      .get(
        input.originId,
        input.originSeq,
        input.accountId,
        input.operationId,
        input.workspaceId,
        input.replicationEpoch,
        input.streamIdentity,
      );
    return row ? rowToLogRow(row) : null;
  });
}

/** The copies that keep the `publication` reason now. Runs inside the caller's transaction. */
export function publicationReasonCopiesInTransaction(storage: StorageContext): string[] {
  return storage.db
    .prepare(
      "SELECT workspace_id FROM sync_relay_automation_workspace_reasons WHERE reason = 'publication'",
    )
    .all()
    .map((row) => String(row.workspace_id));
}

/** Exactly these copies keep the `publication` reason. Runs inside the caller's write transaction. */
export function setPublicationReasonsInTransaction(
  storage: StorageContext,
  workspaceIds: readonly string[],
): void {
  const ids = JSON.stringify(workspaceIds);
  storage.db
    .prepare(
      `DELETE FROM sync_relay_automation_workspace_reasons
     WHERE reason = 'publication' AND workspace_id NOT IN (SELECT value FROM json_each(?))`,
    )
    .run(ids);
  storage.db
    .prepare(
      `INSERT OR IGNORE INTO sync_relay_automation_workspace_reasons (workspace_id, reason)
     SELECT value, 'publication' FROM json_each(?)`,
    )
    .run(ids);
}

/** Turns rows settled more than OPERATION_KEEP_SETTLED_MS ago into tombstones. Returns how many. */
export function tombstoneSettledOperations(storage: StorageContext, nowMs: number): number {
  return storage.tx(() =>
    Number(
      storage.db
        .prepare(
          `UPDATE sync_relay_account_operations SET ${tombstone("stage")}
     WHERE rowid IN (SELECT rowid FROM sync_relay_account_operations
       WHERE settled_at_ms IS NOT NULL AND settled_at_ms < ? LIMIT ?)`,
        )
        .run(nowMs - OPERATION_KEEP_SETTLED_MS, OPERATION_TOMBSTONE_BATCH).changes,
    ),
  );
}
