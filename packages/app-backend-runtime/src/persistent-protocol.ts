import { createHash, randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { approvedTables, boundedText, runtimeLimits } from "./protocol.js";
import type {
  AppOperationFile,
  AppOperationRefusal,
  JsonValue,
  RuntimeLimits,
} from "./protocol.js";
import type { JournalExportRecord } from "./journal.js";
import type { PersistentAppBackend } from "./persistent.js";
import type { GuestRequest } from "./guest.js";
import type { WorkerOwnership } from "./worker-ownership.js";
import type { MigrationPreviewTableSummary } from "./migration-preview-report.js";
import type { DatabaseSync } from "node:sqlite";

export interface DatasetScope {
  workspaceId: string;
  datasetId: string;
  hostEpoch: string;
  approvedRevisionHash: string;
}
export interface DatasetCursor {
  revision: number;
  digest: string;
}
export interface PersistentOpenInput {
  directory: string;
  ownership?: WorkerOwnership;
  checkpointPath?: string;
  /** Host-created snapshot immediately before a verified column removal. */
  fieldRecovery?: {
    path: string;
    schemaSql: string;
    column: string;
    approvedRevisionHash: string;
    cursor: DatasetCursor;
  };
  requireCheckpointCursor?: boolean;
  schemaSql: string;
  tables: string[];
  scope: DatasetScope;
  cursor: DatasetCursor;
  databaseBytes?: number;
  limits?: Partial<Omit<RuntimeLimits, "databaseBytes">>;
  queueDeadlineMs?: number;
  // Cancels opening: the host kills the starting worker and rejects with the signal's reason.
  signal?: AbortSignal;
}
export interface PersistentPrepareInput {
  profile?: "bulk";
  /** The supervisor verified the generated rules and executable for this read. */
  generatedBoardRead?: boolean;
  /** Per-operation table access, bounded by the opened Collection. */
  tables?: string[];
  expected: DatasetCursor;
  source: string;
  operation: string;
  caller: JsonValue;
  input: JsonValue;
  nowMs: number;
  requestId: string;
  secret?: string;
  readOnly?: boolean;
  files?: AppOperationFile[];
}
export interface OperationMetrics {
  statementCount: number;
  rowsRead: number;
}
export type PersistentSqlParam = string | number | null;
export interface PersistentSqlInput {
  expected: DatasetCursor;
  sql: string;
  params?: PersistentSqlParam[];
  explain?: boolean;
  maxRows?: number;
  maxBytes?: number;
}
export interface PersistentSqlResult {
  columns: string[];
  rows: PersistentSqlParam[][];
  truncated: boolean;
  durationMs: number;
  revision: number;
  explain: boolean;
}
// The worker creates this ID, and the journal hashes it with the changeset.
// A plain UUID (including one from an older worker) makes no claim about the writes.
const updateOnlyPrefix = "u1:";
export function newProposalId(updateOnly: boolean): string {
  return (updateOnly ? updateOnlyPrefix : "") + randomUUID();
}
export function updateOnlyProposal(id: string): boolean {
  return (
    id.startsWith(updateOnlyPrefix) &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
      id.slice(updateOnlyPrefix.length),
    )
  );
}
export function validProposalId(id: unknown): id is string {
  return (
    typeof id === "string" &&
    (/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id) ||
      updateOnlyProposal(id))
  );
}

export interface PreparedOperation {
  proposalId: string;
  readOnly: boolean;
  result: JsonValue;
  resultJson: string;
  changeset: Uint8Array;
  changesetSha256: string;
  attachedFileIds: string[];
  metrics?: OperationMetrics;
  /**
   * Each approved table's column names, in the order a changeset records
   * them. A migration can reorder columns, so reading a changeset needs
   * these; the reader checks them against the approved definition.
   */
  columns: Record<string, string[]>;
}
export type PreparedOperationWire = Omit<PreparedOperation, "result">;
export interface FinalizeOperation extends DatasetCursor {
  proposalId: string;
  previousDigest: string;
  changesetSha256: string;
}
export interface CommittedChangeset extends DatasetCursor {
  previousDigest: string;
  changesetSha256: string;
  changeset: Uint8Array;
}
export const REPLAY_BATCH_EVENTS = 64;
export const REPLAY_BATCH_BYTES = 32 * 1024 * 1024;

type ReplayEvent = Extract<JournalExportRecord, { kind: "event" }>;

/** Buffer a single run on a disposable worker. Flush before changing workers or publishing a page. */
export function createReplayBatch(
  worker: Pick<PersistentAppBackend, "apply" | "applyBatch">,
  authorize: () => void,
  read: (record: ReplayEvent) => Promise<Uint8Array>,
) {
  const events: CommittedChangeset[] = [];
  let bytes = 0;
  async function flush() {
    // The worker checks foreign keys before returning each complete prefix.
    while (events.length) {
      authorize();
      const applied = await worker.applyBatch(events, 1000);
      authorize();
      events.splice(0, applied.revision - events[0]!.revision + 1);
    }
    bytes = 0;
  }
  return {
    flush,
    async add(record: ReplayEvent) {
      if (events.length >= REPLAY_BATCH_EVENTS || bytes + record.byteLength > REPLAY_BATCH_BYTES)
        await flush();
      const event = {
        revision: record.cursor.revision,
        digest: record.cursor.digest,
        previousDigest: record.previousDigest,
        changesetSha256: record.changesetSha256,
        changeset: await read(record),
      };
      // A journal can allow a single change larger than the batch transport limit.
      if (record.byteLength > REPLAY_BATCH_BYTES) {
        authorize();
        await worker.apply(event);
        authorize();
      } else {
        events.push(event);
        bytes += record.byteLength;
      }
    },
  };
}

export const DEFAULT_WORKER_MEMORY_BYTES = 256 * 1024 * 1024;
export interface MigrateCheckpointInput {
  path: string;
  schemaSql: string;
  tables: string[];
  migrationSql: string;
  reportPath?: string;
}
export interface MigratedCheckpoint {
  path: string;
  cursor: DatasetCursor;
  report?: { tables: MigrationPreviewTableSummary[]; bytes: number };
}
export interface OpenRequest extends Omit<
  PersistentOpenInput,
  "limits" | "databaseBytes" | "queueDeadlineMs" | "signal"
> {
  limits: RuntimeLimits;
}
export type PersistentCommand =
  | { kind: "open"; input: OpenRequest }
  | {
      kind: "prepare";
      generatedBoardRead?: boolean;
      expected: DatasetCursor;
      profile?: "bulk";
      guest: Omit<GuestRequest, "limits" | "source"> & { source?: string };
    }
  | { kind: "finalize"; input: FinalizeOperation }
  | { kind: "discard"; proposalId: string }
  | { kind: "apply"; input: CommittedChangeset }
  | { kind: "applyBatch"; input: CommittedChangeset[]; chunkMs?: number }
  | { kind: "snapshot"; path: string }
  | { kind: "migrateCheckpoint"; input: MigrateCheckpointInput }
  | { kind: "querySql"; input: PersistentSqlInput }
  | { kind: "close" };
export type PersistentResult =
  | DatasetCursor
  | PreparedOperationWire
  | MigratedCheckpoint
  | PersistentSqlResult
  | null;
export type PersistentReply =
  | { id: number; ok: true; result: PersistentResult }
  | {
      id: number;
      ok: false;
      error: string;
      code: string;
      refusal?: AppOperationRefusal;
      /** What the operation's code threw, for its owner's trace. Never part of `error`. */
      diagnostic?: string;
    };
// Sent by the worker as each step of a command starts, so the host can tell
// slow work from a worker that stopped. A step that runs under a CPU budget of
// its own and reports nothing inside, such as the integrity check, names that
// budget, and the host lets the step stay quiet long enough to use it.
export type PersistentProgress = { id: number; progress: string; cpuBudgetMs?: number };
// Runs a step of the dataset worker under one of its CPU budgets: the app's
// code, or a check over `bytes` of data.
export interface CpuBudgets {
  appCode<T>(run: () => T): T;
  datasetCheck<T>(bytes: number, run: () => T): T;
}
export const unbudgeted: CpuBudgets = {
  appCode: (run) => run(),
  datasetCheck: (_bytes, run) => run(),
};
// Free pages are left out, so deleting rows cannot raise a check's allowance.
export function databaseBytes(db: DatabaseSync): number {
  return Number(
    db
      .prepare(
        "SELECT (page_count-freelist_count)*page_size AS bytes FROM pragma_page_count(),pragma_freelist_count(),pragma_page_size()",
      )
      .get()!.bytes,
  );
}
// A whole-dataset loop reports its step again after this many rows, so the
// host's silence limit sees progress and the CPU budget decides how long it runs.
export const HEARTBEAT_ROWS = 1000;
// The worker sends {ready:true} once, after it has loaded and listens for commands.
export type PersistentWorkerMessage = PersistentReply | PersistentProgress | { ready: true };

export class PersistentRuntimeError extends Error {
  /** Set by the supervisor when this failure makes the dataset wait before it reopens. */
  retryAfterMs?: number;
  /** Set when full storage is the reason: the host's words for it, which callers may see. */
  storageFull?: string;
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PersistentRuntimeError";
  }
}
export function reject(code: string, message: string): never {
  throw new PersistentRuntimeError(code, message);
}
export function digest(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
export function checkDigest(value: string): void {
  if (!/^[a-f0-9]{64}$/.test(value)) reject("invalid_input", "Invalid dataset digest.");
}
export function checkCursor(cursor: DatasetCursor): void {
  if (!cursor || !Number.isSafeInteger(cursor.revision) || cursor.revision < 0)
    reject("invalid_input", "Invalid dataset revision.");
  checkDigest(cursor.digest);
}
export function checkSqlQuery(
  input: Omit<PersistentSqlInput, "expected">,
  maxSqlBytes: number,
): {
  sql: string;
  params: PersistentSqlParam[];
  explain: boolean;
  maxRows: number;
  maxBytes: number;
} {
  const sql = boundedText(input.sql, maxSqlBytes, "SQL query");
  const params = input.params ?? [];
  if (
    !Array.isArray(params) ||
    params.length > 128 ||
    params.some(
      (v) => v !== null && typeof v !== "string" && (typeof v !== "number" || !Number.isFinite(v)),
    )
  )
    reject("invalid_input", "SQL parameters must be scalar values.");
  const maxRows = input.maxRows ?? 200,
    maxBytes = input.maxBytes ?? 256 * 1024;
  if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > 1000)
    reject("invalid_input", "Choose a row limit from 1 to 1000.");
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1024 || maxBytes > 1024 * 1024)
    reject("invalid_input", "Invalid SQL response size limit.");
  return { sql, params: [...params], explain: input.explain === true, maxRows, maxBytes };
}
export function trustedPath(path: string): string {
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0"))
    reject("invalid_input", "Dataset paths must be absolute.");
  return path;
}
export function openRequest(input: PersistentOpenInput): OpenRequest {
  trustedPath(input.directory);
  if (input.ownership) {
    trustedPath(input.ownership.root);
    if (
      typeof input.ownership.session !== "string" ||
      !/^[a-f0-9-]{36}$/.test(input.ownership.session)
    )
      reject("invalid_input", "Invalid worker ownership session.");
  }
  if (input.checkpointPath) trustedPath(input.checkpointPath);
  if (input.fieldRecovery) {
    trustedPath(input.fieldRecovery.path);
    checkCursor(input.fieldRecovery.cursor);
    checkDigest(input.fieldRecovery.approvedRevisionHash);
    if (
      !input.checkpointPath ||
      input.tables.length !== 1 ||
      input.fieldRecovery.cursor.revision + 1 !== input.cursor.revision
    )
      reject("invalid_input", "Invalid field restore point.");
  }
  checkCursor(input.cursor);
  if (input.cursor.revision > 0 && !input.checkpointPath)
    reject("invalid_input", "A committed dataset requires a checkpoint.");
  for (const value of [input.scope.workspaceId, input.scope.datasetId, input.scope.hostEpoch]) {
    if (typeof value !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(value))
      reject("invalid_input", "Invalid dataset scope.");
  }
  checkDigest(input.scope.approvedRevisionHash);
  const databaseBytes = input.databaseBytes ?? 128 * 1024 * 1024;
  if (
    !Number.isSafeInteger(databaseBytes) ||
    databaseBytes < 4096 ||
    databaseBytes > 128 * 1024 * 1024
  )
    reject("invalid_input", "Invalid dataset storage reservation.");
  const limits = { ...runtimeLimits(input.limits), databaseBytes };
  return {
    directory: input.directory,
    checkpointPath: input.checkpointPath,
    ...(input.fieldRecovery ? { fieldRecovery: structuredClone(input.fieldRecovery) } : {}),
    requireCheckpointCursor: input.requireCheckpointCursor === true,
    ...(input.ownership
      ? { ownership: { root: input.ownership.root, session: input.ownership.session } }
      : {}),
    tables: approvedTables(input.tables),
    schemaSql: boundedText(input.schemaSql, limits.sourceBytes, "Database schema"),
    scope: {
      workspaceId: input.scope.workspaceId,
      datasetId: input.scope.datasetId,
      hostEpoch: input.scope.hostEpoch,
      approvedRevisionHash: input.scope.approvedRevisionHash,
    },
    cursor: { revision: input.cursor.revision, digest: input.cursor.digest },
    limits,
  };
}

export const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
