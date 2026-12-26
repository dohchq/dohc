import { parseDatasetRevision } from "@dohc/security-contract/dataset";
import { datasetChangeDigest } from "@dohc/security-contract/dataset-artifacts";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  APP_BACKEND_OPERATION_FILES,
  AppBackendLimitError,
  appBackendLimit,
  type AppBackendChanges,
} from "@dohc/security-contract/app-backend";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import {
  AppBackendRuntimeError,
  isAppBackendRuntimeError,
  approvedTables,
  boundedText,
  DEFAULT_LIMITS,
  operationLimits,
  type AppOperationRefusal,
} from "./protocol.js";
import type { AppOperationFile, JsonValue } from "./protocol.js";
import {
  JournalError,
  type DatasetCursor,
  type DatasetHead,
  type DatasetJournal,
  type DatasetScope,
  type CommitOperationInput,
  type JournalCommit,
  type OperationDraft,
  type ReceiptKey,
  type TransitionCheckpointInput,
  type CheckpointStage,
  type CheckpointStageAllocation,
} from "./journal.js";
import {
  openPersistentAppBackend,
  PersistentRuntimeError,
  type OperationMetrics,
  type PersistentAppBackend,
  type PersistentOpenInput,
  type PersistentRuntimeOptions,
  type PersistentSqlParam,
  type PersistentSqlResult,
} from "./persistent.js";
export type { OperationMetrics, PersistentSqlParam, PersistentSqlResult } from "./persistent.js";
import { createReplayBatch } from "./persistent-protocol.js";
import { acquireSupervisorOwnership, type SupervisorOwnership } from "./worker-ownership.js";
import { DatasetChangedError } from "@dohc/app-backend-runtime/dataset-error";
import {
  readMigrationPreviewReportPage,
  type MigrationPreviewReportPage,
  type MigrationPreviewTableSummary,
} from "./migration-preview-report.js";
export type {
  MigrationPreviewValue,
  MigrationPreviewChange,
  MigrationPreviewTableSummary,
  MigrationPreviewReportPage,
} from "./migration-preview-report.js";
import { createWorkerTurns } from "./worker-turns.js";

/** A batch stops taking rows at any of these, so other work waits about a second at most and one commit stays bounded. */
const BATCH_MS = 1_000,
  BATCH_RESULT_BYTES = 1024 * 1024,
  BATCH_CHANGE_BYTES = 16 * 1024 * 1024;

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
function boundedFiles(files: AppOperationFile[] | undefined): string {
  if (files !== undefined) {
    if (!Array.isArray(files)) throw new Error("Invalid operation files.");
    if (files.length > APP_BACKEND_OPERATION_FILES)
      throw new AppBackendLimitError(
        appBackendLimit(
          "Collection action files",
          APP_BACKEND_OPERATION_FILES,
          files.length,
          "files",
        ),
      );
  }
  return boundedText(JSON.stringify(files ?? []), 32 * 1024, "Operation files");
}

interface DatasetAccess {
  scope: DatasetScope;
  tables: string[];
  signal?: AbortSignal;
  authorize(): void;
}
export interface DatasetInvocation extends DatasetAccess {
  profile?: "bulk";
  /** Recover the full host-approved schema, but grant the operation only tables. */
  restrictTables?: true;
  /** Narrower generated operation source when a pinned revision's field ceiling is smaller than current rules. */
  source?: string;
  operation: string;
  caller: JsonValue;
  callerKey: string;
  input: JsonValue;
  idempotencyKey: string;
  payloadSha256: string;
  readOnly: boolean;
  files?: AppOperationFile[];
  /** Derived by the trusted host. Called again at commit and before disclosure. */
  authorize(): void;
  /** Derived by the trusted host. Awaited after a write's operation runs and before its commit. */
  beforeCommit?: () => Promise<void>;
  accountAndAttach?: CommitOperationInput["accountAndAttach"];
  /** Runs inside the commit transaction. A receipt replay never reaches it. */
  recordCommit?: (commit: Readonly<DatasetCommit>) => unknown;
  /** Why the operation must not run on this input, or null. A receipt replay never reaches it. */
  refuseInput?: (input: JsonValue) => AppOperationRefusal | null;
  /**
   * Why a write's result must not commit, or null. Called after the operation
   * runs and before its commit; a refusal rolls the write back like one the
   * operation made, and keeps no receipt.
   */
  refuseResult?: (result: JsonValue) => AppOperationRefusal | null;
}
/** One record change of a batch, with its own retry key. */
export type DatasetInvocationRow = Pick<
  DatasetInvocation,
  "input" | "idempotencyKey" | "payloadSha256" | "files" | "accountAndAttach"
> & {
  /** Why the host could not prepare this row. It fails alone, unless it is already saved. */
  failure?: unknown;
};
/** The same write for many rows. Each row keeps its own event, receipt and automation claims. */
export interface DatasetInvocationBatch extends Omit<
  DatasetInvocation,
  keyof DatasetInvocationRow | "readOnly" | "restrictTables"
> {
  rows: DatasetInvocationRow[];
}
/** What became of one row. Only `saved` changed a record. `not_run` can be sent again as it is. */
export type DatasetRowOutcome =
  | { kind: "saved"; result: JsonValue; revision: number; replayed: boolean }
  | { kind: "refused"; code: string; message: string }
  | { kind: "failed"; message: string }
  | { kind: "not_run" };
export interface DatasetBatchResult {
  rows: DatasetRowOutcome[];
  /** The Collection's revision after the batch. */
  revision: number;
  metrics: OperationMetrics;
  changesetBytes: number;
  /** What stopped the save, or else the first `failed` row, threw. For the owner's trace. */
  error?: unknown;
}
/** A committed change, with each approved table's columns in the order a changeset records them. */
export interface DatasetCommit extends JournalCommit {
  columns: Readonly<Record<string, readonly string[]>>;
}
export interface DatasetMigration extends DatasetAccess {
  approvalAgent?: import("@dohc/security-contract/approval-provenance").ApprovalAgent | null;
  expected: DatasetCursor;
  newTables: string[];
  schemaSql: string;
  source: string;
  definitionJson: string;
  approvedRevisionHash: string;
  migrationSql: string;
  /** Current owner membership and immutable approval; the journal checks the old cursor. */
  authorize(): void;
  account?: TransitionCheckpointInput["account"];
  /** Reserve and release checkpoint staging bytes in the authoritative host transaction. */
  accountStage?: (allocation: Readonly<CheckpointStageAllocation>) => unknown;
}
export interface DatasetInvocationResult {
  profile?: "bulk";
  /** Answers `changes` of an invoke. With `ids`, `result` holds only the changed rows. */
  changes?: AppBackendChanges;
  result: JsonValue;
  revision: number;
  replayed: boolean;
  metrics?: OperationMetrics;
  changesetBytes?: number;
}
export interface DatasetSqlQuery extends DatasetAccess {
  sql: string;
  params?: PersistentSqlParam[];
  explain?: boolean;
  maxRows?: number;
}
type PreviewMigration = DatasetMigration & {
  authorityKey: string;
  restoreThrough?: DatasetCursor;
  fieldRecovery?: { before: DatasetCursor; fieldId: string; column: string };
};
export interface DatasetMigrationCandidate {
  candidateId: string;
  expected: DatasetCursor;
  approvedRevisionHash: string;
  checkpointSha256: string;
  /** The revision and migration this candidate applies, as `datasetChangeDigest` names them. */
  changeSha256: string;
  expiresAtMs: number;
  preview: { tables: MigrationPreviewTableSummary[]; firstPage: MigrationPreviewReportPage };
  /** Set when the candidate holds the records saved at this journal revision instead of running SQL. */
  restore?: { revision: number };
  restoredField?: string;
}
export interface DatasetMigrationCandidateAccess extends DatasetAccess {
  candidateId: string;
  /** Fresh host-derived owner and lifecycle identity, never supplied by the browser. */
  authorityKey: string;
}
export interface DatasetMigrationApproval extends DatasetMigrationCandidateAccess {
  /** Recheck live access after the change is durable, without rechecking preconditions. */
  authorizeAfterCommit?(): void;
  approvalAgent?: import("@dohc/security-contract/approval-provenance").ApprovalAgent | null;
  checkpointSha256: string;
  account?: TransitionCheckpointInput["account"];
  accountStage?: DatasetMigration["accountStage"];
}
type Candidate = {
  result: DatasetMigrationCandidate;
  authorityKey: string;
  directory: string;
  path: string;
  reportPath: string;
  capacityBytes: number;
  source: string;
  schemaSql: string;
  definitionJson: string;
  timer: ReturnType<typeof setTimeout>;
  committed?: DatasetCursor;
  busy?: boolean;
  reservations: CheckpointStage[];
  filesRemoved?: boolean;
};
export interface DatasetSupervisorOptions {
  journal: DatasetJournal;
  /**
   * The host's private folder for workers, never an app-supplied path. The
   * supervisor asks until it holds the folder: at creation, then whenever a
   * worker must start. A host refuses with words a person reads until it has
   * prepared the folder. It must exist; the supervisor creates nothing
   * outside it.
   */
  directory(): Promise<string>;
  /**
   * Runs once, while this supervisor first holds its folder and before it
   * makes a worker folder: the host's exclusive startup maintenance.
   */
  startup?(): void | Promise<void>;
  runtime?: PersistentRuntimeOptions;
  maxWorkers?: number;
  /**
   * The account a workspace's Collections count for, so accounts take turns with the workers and each leaves waiting
   * room for the others. Asked once while a Collection is in use. Without it, everything here is one account's.
   */
  accountOf?(scope: DatasetScope): string;
  idleMs?: number;
  queueMs?: number;
  nowMs?: () => number;
  /** Maximum journal events between successful materialization caches. */
  materializationEvents?: number;
  /** Minimum replay interval between checkpoints; a costly checkpoint extends it to four times its duration. */
  replayCacheMs?: number;
  /**
   * Longest wait before reopening a dataset whose last reopen or replay ran out of time or CPU. The wait keeps one
   * app from holding shared workers with the same failing work. 0 turns it off, for a host that serves only its owner.
   */
  reopenWaitCapMs?: number;
  onMaintenanceError?: (scope: DatasetScope, error: unknown) => void;
  /** Host-lifetime maintenance authority and quota, independent of any request credential. */
  maintenanceStorage?: {
    authorize(): void;
    /**
     * `needed` marks a copy that a reopen cannot continue without. A host may let it past a limit that refuses new
     * content. Throw `DatasetStorageFullError` when storage is full, so callers learn why.
     */
    account(
      allocation: Readonly<CheckpointStageAllocation> & { readonly needed?: boolean },
    ): unknown;
  };
}
type Worker = {
  runtime: PersistentAppBackend;
  directory: string;
  cursor: DatasetCursor;
  tables: string[];
  /** When it was ready to serve, after any replay, on the `performance.now()` clock. */
  readyAt: number;
};
type Job = {
  bytes: number;
  deadline: number;
  work(): Promise<unknown>;
  resolve(result: unknown): void;
  reject(error: unknown): void;
  timeout: ReturnType<typeof setTimeout>;
  abort(): void;
  signal?: AbortSignal;
};
type Lane = {
  scope: DatasetScope;
  account: string;
  lifecycle: AbortController;
  /** The running job. It counts as waiting until it has a worker. */
  admission?: { bytes: number; deadline: number; waiting: boolean };
  queue: Job[];
  active: boolean;
  idleSince: number;
  worker?: Worker;
  stopping?: Promise<void>;
  idle?: ReturnType<typeof setTimeout>;
  done?: Promise<void>;
  nextMaterializationRevision?: number;
  /** A cache that failed validation at reopen. It counts as no cache, so a replay replaces it. */
  rejectedCacheId?: string;
};
const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const REOPEN_WAIT_MS = 5_000;
/**
 * Collections saving a checkpoint at once, however many workers run. Each save holds room for two copies of its
 * Collection, up to 128 MiB each by default, so more could fill a desktop home's 1 GiB and push out saved app versions.
 */
const MAX_CHECKPOINT_SAVES = 4;
/** A dataset whose reopen ran out of time or CPU refuses to reopen until its wait ends. */
export class DatasetReopenWaitError extends Error {
  readonly code = "dataset_reopen_wait";
  constructor(
    readonly retryAfterMs: number,
    /** Set when full storage is the reason: the host's words for it, which callers may see. */
    readonly storageFull?: string,
  ) {
    const unit = retryAfterMs >= 60_000 ? "minute" : "second";
    const count = Math.ceil(retryAfterMs / (unit === "minute" ? 60_000 : 1000));
    super(
      `${storageFull ?? "This Collection is waiting to reopen."} Try again in ${count} ${unit}${count === 1 ? "" : "s"}.`,
    );
    this.name = "DatasetReopenWaitError";
  }
}
/** The host has no room for a Collection's copy. Callers see the message, so the host keeps paths and sizes out of it. */
export class DatasetStorageFullError extends Error {
  override readonly name = "DatasetStorageFullError";
}
const WORKER_FAILURES = new Set([
  "worker_budget",
  "worker_stalled",
  "worker_deadline",
  "worker_stopped",
  "worker_closed",
  "replay_not_saved",
  "reopen_failed",
  "queue_full",
  "queue_deadline",
]);
async function fileBytes(path: string, optional = false): Promise<number> {
  try {
    const info = await lstat(path);
    if (!info.isFile()) throw new Error("A Collection's working file is not a regular file.");
    return info.size;
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
}
const waitedTooLong = () =>
  new PersistentRuntimeError(
    "queue_deadline",
    "This Collection stayed busy too long, so dohc stopped waiting. Try again.",
  );
const tooMuchWork = (message: string) => new PersistentRuntimeError("queue_full", message);
const MAX_WAITING_REQUESTS = 128,
  MAX_WAITING_BYTES = 16 * 1024 * 1024;
const mebibytes = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1);
const deleted = () => new DatasetChangedError("This Collection was permanently deleted.");
const inactive = () =>
  new DatasetChangedError(
    "This host stopped accepting changes to this Collection. Its owner can publish its app again to finish moving it, or finish restoring it from its recovery file.",
  );
/**
 * A dataset worker failure, or a refusal while dohc is busy, that the caller can retry. `retryAfterMs` is set when the
 * failure made the dataset wait before it reopens. Public package entrypoints can contain separate bundled copies of
 * the error class.
 */
export function isDatasetWorkerFailure(
  error: unknown,
): error is Error & { code: string; retryAfterMs?: number; storageFull?: string } {
  const code = (error as { code?: unknown } | undefined)?.code,
    retryAfterMs = (error as { retryAfterMs?: unknown } | undefined)?.retryAfterMs;
  return (
    error instanceof Error &&
    error.name === "PersistentRuntimeError" &&
    typeof code === "string" &&
    WORKER_FAILURES.has(code) &&
    (retryAfterMs === undefined || (Number.isSafeInteger(retryAfterMs) && Number(retryAfterMs) > 0))
  );
}
/** Public package entrypoints can contain separate bundled copies of the error class. */
export function isDatasetReopenWaitError(error: unknown): error is DatasetReopenWaitError {
  return (
    error instanceof Error &&
    error.name === "DatasetReopenWaitError" &&
    (error as Partial<DatasetReopenWaitError>).code === "dataset_reopen_wait" &&
    Number.isSafeInteger((error as Partial<DatasetReopenWaitError>).retryAfterMs) &&
    (error as DatasetReopenWaitError).retryAfterMs > 0
  );
}
function copyScope(value: DatasetScope): DatasetScope {
  if (
    !value ||
    ![value.workspaceId, value.datasetId].every(
      (part) => typeof part === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(part),
    )
  )
    throw new Error("Invalid dataset scope.");
  return { workspaceId: value.workspaceId, datasetId: value.datasetId };
}
const sameCursor = (left: DatasetCursor, right: DatasetCursor) =>
  left.workspaceId === right.workspaceId &&
  left.datasetId === right.datasetId &&
  left.hostEpoch === right.hostEpoch &&
  left.approvedRevisionHash === right.approvedRevisionHash &&
  left.revision === right.revision &&
  left.digest === right.digest;
const sameAuthority = (left: DatasetCursor, right: DatasetCursor) =>
  left.workspaceId === right.workspaceId &&
  left.datasetId === right.datasetId &&
  left.hostEpoch === right.hostEpoch &&
  left.approvedRevisionHash === right.approvedRevisionHash;

/**
 * Version 7 UUIDs from one clock, each sorting after the one before even when the clock repeats or steps back.
 * Generated Collection rules use the request id as a new record's id and list by id when no sort is set,
 * so records list in the order they were added.
 */
export function orderedRequestIds(now: () => number = Date.now): () => string {
  let lastMs = -1,
    counter = 0;
  return () => {
    let ms = Math.max(Math.trunc(now()), 0);
    if (ms > lastMs) counter = 0;
    else if (++counter > 0xfff) {
      ms = lastMs + 1;
      counter = 0;
    } else ms = lastMs;
    lastMs = ms;
    const bytes = randomBytes(16);
    bytes.writeUIntBE(ms, 0, 6);
    bytes[6] = 0x70 | (counter >> 8);
    bytes[7] = counter & 0xff;
    bytes[8] = 0x80 | (bytes[8]! & 0x3f);
    const hex = bytes.toString("hex");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  };
}

/** Coordinates one authority journal and recoverable workers. This is not a public request handler. */
export async function createDatasetSupervisor(options: DatasetSupervisorOptions) {
  const maxWorkers = options.maxWorkers ?? 4,
    idleMs = options.idleMs ?? 30_000,
    queueMs = options.queueMs ?? 30_000;
  const materializationEvents = options.materializationEvents ?? 128,
    replayCacheMs = options.replayCacheMs ?? 1000;
  const reopenWaitCapMs = options.reopenWaitCapMs ?? 30 * 60_000;
  for (const [value, max] of [
    [maxWorkers, 16],
    [idleMs, 300_000],
    [queueMs, 60_000],
    [materializationEvents, 4096],
  ]) {
    if (!Number.isSafeInteger(value) || value < 1 || value > max)
      throw new Error("Invalid dataset worker limit.");
  }
  if (!Number.isSafeInteger(replayCacheMs) || replayCacheMs < 0 || replayCacheMs > 60_000)
    throw new Error("Invalid dataset worker limit.");
  if (
    !Number.isSafeInteger(reopenWaitCapMs) ||
    reopenWaitCapMs < 0 ||
    reopenWaitCapMs > 24 * 60 * 60_000
  )
    throw new Error("Invalid dataset worker limit.");
  // The supervisor holds its folder from the first time the host gives it
  // one: at once when it can, or else when the first worker needs it. Until
  // then, nothing here writes, and nothing stops another supervisor.
  let ownership: SupervisorOwnership | undefined,
    acquiring: Promise<SupervisorOwnership> | undefined;
  function own(root: string): Promise<SupervisorOwnership> {
    if (ownership) return Promise.resolve(ownership);
    return (acquiring ??= (async () => {
      const owner = await acquireSupervisorOwnership(root);
      try {
        await options.startup?.();
        if (closed)
          throw new Error("dohc closed this workspace's Collections. Open the workspace again.");
      } catch (error) {
        owner.close();
        throw error;
      }
      return (ownership = owner);
    })().finally(() => {
      acquiring = undefined;
    }));
  }
  async function owned(): Promise<SupervisorOwnership> {
    if (ownership) return ownership;
    const root = await options.directory();
    if (closed)
      throw new Error("dohc closed this workspace's Collections. Open the workspace again.");
    return own(root);
  }
  const lanes = new Map<string, Lane>();
  const blockedMaintenance = new Set<string>();
  /** Collections whose copy could not be saved, with the storage reason last logged. Other causes share one entry. */
  const maintenanceWarnings = new Map<string, string>();
  const maintenance = new Map<string, { cancel: AbortController; done: Promise<void> }>();
  const candidates = new Map<string, Candidate>();
  const candidateCleanup = new Set<Promise<void>>();
  // A failed reopen would repeat the same work, so each doubles the wait before the next one.
  // The count starts over once the longest wait has passed since the last wait ended.
  const reopenWaits = new Map<
    string,
    { failures: number; untilMs: number; storageFull?: string }
  >();
  function recordReopenWait(scope: DatasetScope, storageFull?: string): number {
    if (!reopenWaitCapMs) return 0;
    const key = JSON.stringify(scope),
      previous = reopenWaits.get(key),
      at = now();
    const failures =
      previous && at - previous.untilMs < reopenWaitCapMs ? previous.failures + 1 : 1;
    const retryAfterMs = Math.min(REOPEN_WAIT_MS * 2 ** (failures - 1), reopenWaitCapMs);
    reopenWaits.set(key, { failures, untilMs: at + retryAfterMs, storageFull });
    return retryAfterMs;
  }
  function reopenFailure(scope: DatasetScope, error: unknown): unknown {
    const retryAfterMs = recordReopenWait(
      scope,
      error instanceof PersistentRuntimeError ? error.storageFull : undefined,
    );
    if (!retryAfterMs) return error;
    // A storage or validation error can name host paths, so callers get a plain one.
    const failure =
      error instanceof PersistentRuntimeError && WORKER_FAILURES.has(error.code)
        ? error
        : Object.assign(
            new PersistentRuntimeError(
              "reopen_failed",
              "dohc could not reopen this Collection. Try again.",
            ),
            { cause: error },
          );
    failure.retryAfterMs = retryAfterMs;
    return failure;
  }
  let preparingCandidates = 0;
  let closed = false;
  const turns = createWorkerTurns<Lane>({
    maxWorkers,
    stopIdle(lane) {
      if (lane.idle) clearTimeout(lane.idle);
      lane.idle = undefined;
      // Another Collection's cleanup error is not the waiting request's. Its lane goes once nothing uses it.
      void stopWorker(lane)
        .catch(() => {})
        .then(() => pump(lane));
    },
  });
  const now = options.nowMs ?? Date.now,
    requestId = orderedRequestIds(now);
  /**
   * Requests queued in lanes or waiting for a worker share one limit. An account with work waiting is refused once
   * that and its new request pass half the limit, or the room left. One with none waiting may use all that is left.
   */
  function refuseWaiting(account: string, bytes: number): void {
    let requests = 0,
      waitingBytes = 0,
      ownRequests = 0,
      ownBytes = 0;
    for (const lane of lanes.values())
      for (const job of lane.admission?.waiting ? [lane.admission, ...lane.queue] : lane.queue) {
        requests++;
        waitingBytes += job.bytes;
        if (!options.accountOf || lane.account !== account) continue;
        ownRequests++;
        ownBytes += job.bytes;
      }
    if (requests >= MAX_WAITING_REQUESTS)
      throw tooMuchWork(
        `dohc has ${requests} Collection requests waiting, which is its limit. Try again in a moment.`,
      );
    if (waitingBytes + bytes > MAX_WAITING_BYTES)
      throw tooMuchWork(
        `dohc has ${mebibytes(waitingBytes)} MiB of Collection work waiting, and this request's ${mebibytes(bytes)} MiB would pass its limit of 16 MiB. Try again in a moment.`,
      );
    if (ownRequests >= MAX_WAITING_REQUESTS - requests)
      throw tooMuchWork(
        `This account has ${ownRequests} Collection requests waiting, and dohc keeps its last ${MAX_WAITING_REQUESTS - requests} places for others. Try again in a moment.`,
      );
    const ownLimit = Math.min(
      MAX_WAITING_BYTES / (ownRequests ? 2 : 1),
      MAX_WAITING_BYTES - waitingBytes,
    );
    if (ownBytes + bytes > ownLimit)
      throw tooMuchWork(
        `This account has ${mebibytes(ownBytes)} MiB of Collection work waiting. With this request's ${mebibytes(bytes)} MiB it would pass the ${mebibytes(ownLimit)} MiB it can have waiting now. Try again in a moment.`,
      );
  }

  function reportMaintenanceError(scope: DatasetScope, error: unknown): void {
    const key = JSON.stringify(scope),
      reason = error instanceof DatasetStorageFullError ? error.message : "";
    if (maintenanceWarnings.get(key) === reason) return;
    maintenanceWarnings.set(key, reason);
    try {
      options.onMaintenanceError?.({ ...scope }, error);
    } catch {
      /* Diagnostics cannot change a committed response. */
    }
  }
  async function maintainMaterialization(
    lane: Lane,
    reason: "ordinary" | "replay-checkpoint" | "replay-tail" = "ordinary",
    signal?: AbortSignal,
  ): Promise<void> {
    const afterCostlyReplay = reason !== "ordinary";
    const needed = reason === "replay-checkpoint";
    const storage = options.maintenanceStorage && {
        ...options.maintenanceStorage,
        account: (allocation: Readonly<CheckpointStageAllocation>) =>
          options.maintenanceStorage!.account({ ...allocation, needed }),
      },
      worker = lane.worker;
    const key = JSON.stringify(lane.scope);
    if (!storage || !worker || closed) return;
    const notSaved = (cause?: unknown) => {
      const storageFull = cause instanceof DatasetStorageFullError ? cause.message : undefined;
      return Object.assign(
        new PersistentRuntimeError(
          "replay_not_saved",
          storageFull
            ? `${storageFull} Try again later.`
            : "dohc could not save this Collection's records. Try again.",
        ),
        { cause, storageFull },
      );
    };
    const full = () => maintenance.size >= Math.min(maxWorkers, MAX_CHECKPOINT_SAVES);
    if (afterCostlyReplay) {
      await maintenance.get(key)?.done;
      const stop = signal
        ? AbortSignal.any([signal, lane.lifecycle.signal])
        : lane.lifecycle.signal;
      let abort: () => void = () => {};
      const stopped = new Promise<void>((resolve) => (abort = resolve));
      stop.addEventListener("abort", abort, { once: true });
      try {
        // A save never waits for another Collection, so one of these always ends.
        while (full() && !stop.aborted)
          await Promise.race([stopped, ...[...maintenance.values()].map((task) => task.done)]);
      } finally {
        stop.removeEventListener("abort", abort);
      }
      stop.throwIfAborted();
    }
    if (blockedMaintenance.has(key) || maintenance.has(key) || full()) {
      if (needed) throw notSaved();
      return;
    }
    const expected = { ...worker.cursor },
      cancel = new AbortController();
    const reservations: CheckpointStage[] = [];
    let path: string | undefined,
      directory: string | undefined,
      captured = false,
      failure: unknown;
    let releaseCapture!: () => void;
    const captureReady = new Promise<void>((resolve) => (releaseCapture = resolve));
    const authorize = () => {
      if (closed)
        throw new Error("dohc closed this workspace's Collections. Open the workspace again.");
      cancel.signal.throwIfAborted();
      lane.lifecycle.signal.throwIfAborted();
      storage.authorize();
    };
    const done = Promise.resolve().then(async () => {
      try {
        authorize();
        const current = options.journal.head(lane.scope, storage.authorize);
        if (
          !current.active ||
          !sameAuthority(current.cursor, expected) ||
          current.cursor.revision < expected.revision
        )
          throw new Error("The Collection changed while dohc saved its records.");
        const cached = options.journal.materialization({ scope: lane.scope, authorize });
        const previous = cached && cached.checkpointId !== lane.rejectedCacheId ? cached : null;
        const after =
          previous?.cursor.revision ??
          options.journal.captureExport({ scope: lane.scope, authorize, capture: () => null })
            .checkpoint.cursor.revision;
        if (
          expected.revision <= after ||
          (!afterCostlyReplay &&
            expected.revision <
              Math.max(after + materializationEvents, lane.nextMaterializationRevision ?? 0))
        )
          return;
        lane.nextMaterializationRevision = expected.revision + materializationEvents;
        // Account the physical snapshot before SQLite creates it, including its overlap with chunk staging. Nothing
        // writes until it is captured, and every page it can hold is in one of these files.
        const reservedBytes = Math.min(
          (await fileBytes(join(worker.directory, "app.sqlite"))) +
            (await fileBytes(join(worker.directory, "app.sqlite-wal"), true)),
          current.capacityBytes,
        );
        authorize();
        reservations.push(
          options.journal.stageCheckpoint({
            scope: lane.scope,
            expectedBytes: reservedBytes,
            sha256: digest(`materialization-reservation-${randomUUID()}`),
            authorize,
            account: storage.account,
          }),
        );
        directory = await (await owned()).createDirectory();
        authorize();
        path = join(directory, "materialization.sqlite");
        const snapshot = await worker.runtime.snapshot(path);
        if (
          snapshot.path !== path ||
          snapshot.cursor.revision !== expected.revision ||
          snapshot.cursor.digest !== expected.digest
        )
          throw new Error("The Collection changed while dohc saved its records.");
        const info = await lstat(path);
        if (!info.isFile() || info.isSymbolicLink() || info.size < 100 || info.size > reservedBytes)
          throw new Error("This Collection's records are larger than the space reserved for them.");
        // The immutable snapshot owns its cursor and directory. Later operations can use the worker.
        captured = true;
        releaseCapture();
        const file = await open(path, "r"),
          buffer = Buffer.alloc(1024 * 1024),
          hash = createHash("sha256"),
          // A small copy is read once and kept for staging; a larger one is read again.
          kept: Buffer[] | undefined = info.size <= 8 * buffer.length ? [] : undefined;
        const chunk = async (offset: number) => {
          const length = Math.min(buffer.length, info.size - offset),
            into = kept ? Buffer.allocUnsafe(length) : buffer.subarray(0, length);
          for (let bytesRead = 0; bytesRead < length;) {
            authorize();
            const result = await file.read(into, bytesRead, length - bytesRead, offset + bytesRead);
            if (!result.bytesRead)
              throw new Error("dohc did not finish saving this Collection's records.");
            bytesRead += result.bytesRead;
          }
          return into;
        };
        try {
          for (let offset = 0; offset < info.size; offset += buffer.length) {
            const bytes = await chunk(offset);
            hash.update(bytes);
            kept?.push(bytes);
          }
          let stage = options.journal.stageCheckpoint({
            scope: lane.scope,
            expectedBytes: info.size,
            sha256: hash.digest("hex"),
            authorize,
            account: storage.account,
          });
          reservations.push(stage);
          for (let index = 0, offset = 0; offset < info.size; index++, offset += buffer.length) {
            const bytes = kept ? kept[index] : await chunk(offset);
            options.journal.appendCheckpointChunk({ stage, index, bytes, authorize });
          }
          stage = await options.journal.sealMaterializationCheckpoint({ stage, authorize });
          options.journal.cacheMaterialization({
            expected,
            checkpoint: stage,
            authorize,
            account: (allocation) =>
              storage.account({
                scope: lane.scope,
                stage,
                bytes: allocation.bytes - allocation.stagedCreditBytes - allocation.releasedBytes,
              }),
          });
          reopenWaits.delete(key);
          maintenanceWarnings.delete(JSON.stringify(lane.scope));
          reservations.pop();
        } finally {
          await file.close();
        }
      } catch (error) {
        failure = error;
        if (!cancel.signal.aborted && !closed) reportMaintenanceError(lane.scope, error);
        if (path && !captured)
          try {
            await stopWorker(lane);
          } catch (stopError) {
            reportMaintenanceError(lane.scope, stopError);
          }
      } finally {
        let removed = true;
        if (directory)
          try {
            await removeDirectory(directory);
          } catch (error) {
            removed = false;
            blockedMaintenance.add(key);
            reportMaintenanceError(lane.scope, error);
          }
        // If a file cannot be removed, retain its reservation until exclusive startup reclaims both.
        for (let index = reservations.length - 1; index >= 0; index--) {
          if (index === 0 && !removed) continue;
          try {
            options.journal.discardCheckpoint({ stage: reservations[index]!, ...storage });
          } catch (error) {
            blockedMaintenance.add(JSON.stringify(lane.scope));
            reportMaintenanceError(lane.scope, error);
          }
        }
        maintenance.delete(key);
        releaseCapture();
      }
    });
    maintenance.set(key, { cancel, done });
    // Ordinary maintenance lets foreground work continue once its snapshot is
    // captured. Admitted replay maintenance waits until its cache is installed.
    if (!afterCostlyReplay) return captureReady;
    await done;
    if (failure !== undefined && needed) throw notSaved(failure);
  }
  async function cancelMaintenance(scope: DatasetScope): Promise<void> {
    const task = maintenance.get(JSON.stringify(scope));
    if (task) {
      task.cancel.abort(new Error("dohc stopped saving this Collection's records."));
      await task.done;
    }
  }

  async function dropCandidate(candidate: Candidate) {
    if (candidates.get(candidate.result.candidateId) !== candidate) return;
    clearTimeout(candidate.timer);
    const removing = candidate.filesRemoved
      ? Promise.resolve()
      : removeDirectory(candidate.directory);
    candidateCleanup.add(removing);
    try {
      await removing;
      candidate.filesRemoved = true;
      if (options.maintenanceStorage)
        while (candidate.reservations.length) {
          try {
            options.journal.discardCheckpoint({
              stage: candidate.reservations[0]!,
              ...options.maintenanceStorage,
            });
            candidate.reservations.shift();
          } catch (error) {
            if (!closed) throw error;
            break;
          } // Closed authority leaves durable reservations for exclusive startup maintenance.
        }
      candidates.delete(candidate.result.candidateId);
    } finally {
      candidateCleanup.delete(removing);
    }
  }
  function expireCandidate(candidate: Candidate) {
    if (candidate.busy) {
      candidate.timer = setTimeout(() => expireCandidate(candidate), 1000);
      candidate.timer.unref();
      return;
    }
    void dropCandidate(candidate).catch(() => {});
  }
  function findCandidate(input: DatasetMigrationCandidateAccess, checkHead = true): Candidate {
    standing(input);
    const candidate = candidates.get(input.candidateId);
    if (
      !candidate ||
      candidate.authorityKey !== input.authorityKey ||
      candidate.result.expected.workspaceId !== input.scope.workspaceId ||
      candidate.result.expected.datasetId !== input.scope.datasetId
    )
      throw new Error("This preview is no longer available. Preview the change again.");
    if (checkHead && candidate.result.expiresAtMs <= now())
      throw new Error("This preview expired. Preview the change again.");
    if (checkHead) {
      const current = head(input),
        expected = candidate.committed ?? candidate.result.expected;
      if (!current.active || !sameCursor(current.cursor, expected))
        throw new DatasetChangedError(
          "The Collection changed after this preview. Preview the change again.",
        );
    }
    return candidate;
  }

  // Only a folder the supervisor made is removed, so it holds its folder.
  async function removeDirectory(path: string): Promise<void> {
    await ownership!.removeDirectory(path);
  }
  /** With `replace`, the lane keeps its place among the workers for the one it opens next. */
  async function stopWorker(lane: Lane, replace = false): Promise<void> {
    if (lane.stopping) return lane.stopping;
    const worker = lane.worker;
    if (!worker) return;
    lane.worker = undefined;
    const stopped = replace ? undefined : turns.stopping(lane);
    lane.stopping = (async () => {
      try {
        await worker.runtime.close();
      } finally {
        stopped?.();
        await removeDirectory(worker.directory);
      }
    })();
    try {
      await lane.stopping;
    } finally {
      lane.stopping = undefined;
    }
  }
  function assertOpen(input: DatasetAccess): void {
    if (closed)
      throw new Error("dohc closed this workspace's Collections. Open the workspace again.");
    input.signal?.throwIfAborted();
  }
  function standing(input: DatasetAccess): void {
    assertOpen(input);
    const result: unknown = input.authorize();
    if (result && (typeof result === "object" || typeof result === "function") && "then" in result)
      throw new Error("Dataset authority checks must be synchronous.");
  }
  function head(input: DatasetAccess, receipt?: ReceiptKey) {
    return options.journal.head(input.scope, () => standing(input), receipt);
  }
  async function waitForCapacity(
    lane: Lane,
    input: DatasetAccess,
    pending: Promise<void>,
  ): Promise<void> {
    standing(input);
    lane.lifecycle.signal.throwIfAborted();
    const remaining = lane.admission!.deadline - performance.now();
    if (remaining <= 0) throw waitedTooLong();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: () => void = () => {};
    try {
      await new Promise<void>((resolve, reject) => {
        abort = () =>
          reject(input.signal?.aborted ? input.signal.reason : lane.lifecycle.signal.reason);
        input.signal?.addEventListener("abort", abort, { once: true });
        lane.lifecycle.signal.addEventListener("abort", abort, { once: true });
        if (input.signal?.aborted || lane.lifecycle.signal.aborted) abort();
        timer = setTimeout(() => reject(waitedTooLong()), remaining);
        // A different dataset's cleanup error does not determine this request's authority.
        void pending.catch(() => {}).then(resolve);
      });
    } finally {
      if (timer) clearTimeout(timer);
      input.signal?.removeEventListener("abort", abort);
      lane.lifecycle.signal.removeEventListener("abort", abort);
    }
    standing(input);
    lane.lifecycle.signal.throwIfAborted();
    if (performance.now() >= lane.admission!.deadline) throw waitedTooLong();
    if (!head(input).active) throw inactive();
  }
  /**
   * Reserves a worker for the lane, unless it already holds one. The request waits for its turn within its queue
   * deadline. A lane that fails to open its worker gives it up when the job ends.
   */
  async function reserveWorker(lane: Lane, input: DatasetAccess): Promise<void> {
    if (lane.stopping) await waitForCapacity(lane, input, lane.stopping);
    if (!turns.holds(lane)) {
      const given = new Promise<void>((resolve) => turns.ask(lane, resolve));
      try {
        if (!turns.holds(lane)) await waitForCapacity(lane, input, given);
      } finally {
        turns.leave(lane);
      }
    }
    standing(input);
    lane.lifecycle.signal.throwIfAborted();
    if (!head(input).active) throw inactive();
    lane.admission!.waiting = false;
  }
  async function openWorker(
    lane: Lane,
    input: DatasetAccess,
    reopen: { admitted: boolean },
  ): Promise<Worker> {
    const wait = reopenWaits.get(JSON.stringify(lane.scope));
    if (wait && now() < wait.untilMs)
      throw new DatasetReopenWaitError(wait.untilMs - now(), wait.storageFull);
    // Before admission, so a host that refuses the folder says why, and the
    // refusal is not counted as a failed reopen.
    const owner = await owned();
    await reserveWorker(lane, input);
    reopen.admitted = true;
    let directory: string | undefined;
    // A cancelled request, retirement, or host close stops a worker that is still starting.
    const signal = input.signal
      ? AbortSignal.any([input.signal, lane.lifecycle.signal])
      : lane.lifecycle.signal;
    try {
      const current = head(input);
      if (!current.active) throw inactive();
      const canonical = options.journal.captureExport({
        scope: input.scope,
        authorize: () => standing(input),
        capture: () => null,
      }).checkpoint;
      if (!sameAuthority(canonical.cursor, current.cursor))
        throw new Error("This Collection's saved records are damaged.");
      const cache = options.journal.materialization({
        scope: input.scope,
        authorize: () => standing(input),
      });
      async function restore(useCache: boolean): Promise<Worker> {
        const checkpoint = useCache ? cache! : canonical;
        directory = await owner.createDirectory();
        const checkpointPath = join(directory, "checkpoint.sqlite");
        const file = await open(checkpointPath, "wx", 0o600),
          hash = createHash("sha256");
        try {
          for (let offset = 0; offset < checkpoint.byteLength;) {
            const range = {
              scope: input.scope,
              offset,
              length: Math.min(1024 * 1024, checkpoint.byteLength - offset),
              authorize: () => standing(input),
            };
            const bytes = useCache
              ? options.journal.materializationBlob({ ...range, cache: cache! })
              : options.journal.exportBlob({ ...range, record: canonical });
            if (!bytes?.byteLength || bytes.byteLength > range.length)
              throw new Error("Invalid range in the Collection's saved records.");
            hash.update(bytes);
            for (let written = 0; written < bytes.byteLength;) {
              const result = await file.write(
                bytes,
                written,
                bytes.byteLength - written,
                offset + written,
              );
              if (!result.bytesWritten)
                throw new Error("dohc could not write this Collection's saved records. Try again.");
              written += result.bytesWritten;
            }
            offset += bytes.byteLength;
          }
          if (hash.digest("hex") !== checkpoint.sha256)
            throw new Error("This Collection's saved records are damaged.");
        } finally {
          await file.close();
        }
        standing(input);
        const runtime = await openPersistentAppBackend(
          {
            directory,
            checkpointPath,
            requireCheckpointCursor: useCache,
            schemaSql: current.schemaSql,
            tables: input.tables,
            ownership: { root: owner.root, session: owner.session },
            scope: {
              workspaceId: current.cursor.workspaceId,
              datasetId: current.cursor.datasetId,
              hostEpoch: current.cursor.hostEpoch,
              approvedRevisionHash: current.cursor.approvedRevisionHash,
            },
            cursor: { revision: checkpoint.cursor.revision, digest: checkpoint.cursor.digest },
            databaseBytes: current.capacityBytes,
            signal,
          },
          options.runtime,
        );
        return {
          runtime,
          directory,
          cursor: checkpoint.cursor,
          tables: [...input.tables],
          readyAt: performance.now(),
        };
      }
      let worker: Worker;
      if (cache) {
        try {
          worker = await restore(true);
        } catch (error) {
          const after = head(input);
          if (signal.aborted || !after.active || !sameCursor(after.cursor, current.cursor))
            throw error;
          if (directory) await removeDirectory(directory);
          directory = undefined;
          reportMaintenanceError(input.scope, error);
          lane.rejectedCacheId = cache.checkpointId;
          worker = await restore(false);
        }
      } else worker = await restore(false);
      lane.nextMaterializationRevision = worker.cursor.revision + materializationEvents;
      lane.worker = worker;
      return worker;
    } catch (error) {
      if (directory) await removeDirectory(directory);
      throw error;
    }
  }
  async function recover(lane: Lane, input: DatasetAccess): Promise<Worker> {
    const current = head(input);
    if (!current.active) throw inactive();
    if (
      lane.worker &&
      (!sameAuthority(lane.worker.cursor, current.cursor) ||
        !sameTables(lane.worker.tables, input.tables))
    )
      await stopWorker(lane, true);
    // Waiting for a worker slot is admission, not reopening, so it earns no wait.
    const previousWorker = lane.worker;
    const reopen = { admitted: Boolean(previousWorker) };
    try {
      const worker = await reopenAndReplay(lane, input, current.cursor, reopen);
      // A new worker clears earlier failures and starts a new turn. A Collection's tables change only with its rules, so
      // it cannot keep replacing its worker.
      if (worker !== previousWorker) {
        reopenWaits.delete(JSON.stringify(lane.scope));
        worker.readyAt = performance.now();
      }
      return worker;
    } catch (error) {
      if (!reopen.admitted || !reopenFailed(lane, input, current.cursor)) throw error;
      throw reopenFailure(lane.scope, error);
    }
  }
  // Whether a reopen or replay failed on its own work, such as its worker,
  // storage, or checkpoint, rather than because the caller lost access, the
  // request was cancelled, or the dataset changed under it.
  function reopenFailed(lane: Lane, input: DatasetAccess, target: DatasetCursor): boolean {
    if (lane.lifecycle.signal.aborted) return false;
    try {
      standing(input);
      const current = head(input);
      return current.active && sameCursor(current.cursor, target);
    } catch {
      return false;
    }
  }
  async function reopenAndReplay(
    lane: Lane,
    input: DatasetAccess,
    target: DatasetCursor,
    reopen: { admitted: boolean },
  ): Promise<Worker> {
    const worker = lane.worker ?? (await openWorker(lane, input, reopen));
    if (worker.cursor.revision > target.revision)
      throw new Error("This Collection's saved records are newer than its history.");
    const replayStarted = performance.now();
    let replayStart = replayStarted,
      checkpointIntervalMs = replayCacheMs,
      replayedSinceCheckpoint = false;
    while (!sameCursor(worker.cursor, target)) {
      const page = options.journal.events({
        scope: input.scope,
        after: worker.cursor,
        limit: 64,
        authorize: () => standing(input),
      });
      if (!page.events.length) throw new Error("This Collection's history is incomplete.");
      for (const event of page.events) {
        if (event.cursor.revision > target.revision)
          throw new DatasetChangedError(
            "The Collection changed while dohc reopened it. Try again.",
          );
      }
      const applied = await worker.runtime.applyBatch(
        page.events.map((event) => ({
          ...event.cursor,
          previousDigest: event.previousDigest,
          changeset: event.changeset,
          changesetSha256: event.changesetSha256,
        })),
        replayCacheMs,
      );
      worker.cursor = page.events.find(
        (event) => event.cursor.revision === applied.revision,
      )!.cursor;
      standing(input);
      replayedSinceCheckpoint = true;
      // Keep worker batches bounded while amortizing costly checkpoint copies
      // across completed batches. The journal certifies each saved prefix.
      if (
        !sameCursor(worker.cursor, target) &&
        performance.now() - replayStart >= checkpointIntervalMs
      ) {
        const checkpointStart = performance.now();
        await maintainMaterialization(lane, "replay-checkpoint", input.signal);
        replayedSinceCheckpoint = false;
        replayStart = performance.now();
        checkpointIntervalMs = Math.max(replayCacheMs, 4 * (replayStart - checkpointStart));
      }
    }
    // Cache a completed replay when capacity allows; its journal remains authoritative. Without a cache the next reopen
    // repeats this replay, which is bounded: with more left after the interval, it had to save above.
    if (replayedSinceCheckpoint && performance.now() - replayStarted >= replayCacheMs) {
      await maintainMaterialization(lane, "replay-tail", input.signal);
      if (!lane.worker)
        throw new PersistentRuntimeError(
          "replay_not_saved",
          "dohc could not save this Collection's records. Try again.",
        );
    }
    return worker;
  }
  const approvedTableCache = new Map<string, { definitionJson: string; tables: string[] }>();
  function approvedTablesOf(current: DatasetHead): string[] {
    const key = current.cursor.approvedRevisionHash;
    const cached = approvedTableCache.get(key);
    if (cached && cached.definitionJson === current.definitionJson) return cached.tables;
    const tables = parseDatasetRevision(JSON.parse(current.definitionJson)).definition.tables.map(
      (table) => table.sqlName,
    );
    if (approvedTableCache.size >= 64)
      approvedTableCache.delete(approvedTableCache.keys().next().value!);
    approvedTableCache.set(key, { definitionJson: current.definitionJson, tables });
    return tables;
  }
  const sameTables = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && a.every((value, index) => value === b[index]);
  const warmWorker = (lane: Lane, captured: DatasetHead, tables: readonly string[]) =>
    lane.worker &&
    sameCursor(lane.worker.cursor, captured.cursor) &&
    sameTables(lane.worker.tables, tables)
      ? lane.worker
      : undefined;
  async function execute(
    lane: Lane,
    input: DatasetInvocation,
    initialHead?: DatasetHead,
  ): Promise<DatasetInvocationResult> {
    const captured = initialHead ?? head(input);
    if (!captured.active) throw inactive();
    let worker: Worker | undefined;
    const abort = () => {
      void worker?.runtime
        .abort(
          "dohc could not confirm whether this action finished. Try again with the same idempotencyKey.",
        )
        .catch(() => {});
    };
    const currentAuthority = (): DatasetHead => {
      const current = head(input);
      if (!current.active || !sameAuthority(captured.cursor, current.cursor))
        throw new DatasetChangedError(
          "The Collection's rules changed. Reload the Collection. Then try again.",
        );
      return current;
    };
    try {
      const workerTables = input.restrictTables ? approvedTablesOf(captured) : input.tables;
      worker = warmWorker(lane, captured, workerTables);
      // Read with the head that admitted this work, when nothing ran between them.
      const folded = worker ? captured.receipt : undefined;
      if (!worker) {
        worker = await recover(
          lane,
          input.restrictTables ? { ...input, tables: workerTables } : input,
        );
        currentAuthority();
      }
      input.signal?.addEventListener("abort", abort, { once: true });
      if (!input.readOnly) {
        const receipt =
          folded !== undefined
            ? folded
            : options.journal.receipt({ ...input, authorize: () => standing(input) });
        if (receipt) {
          currentAuthority();
          return {
            ...(input.profile === "bulk" ? { profile: input.profile } : {}),
            result: JSON.parse(receipt.resultJson),
            revision: receipt.revision,
            replayed: true,
          };
        }
      }
      const refusedInput = input.refuseInput?.(input.input) ?? null;
      if (refusedInput !== null) throw new AppBackendRuntimeError(refusedInput);
      const prepared = await worker.runtime.prepare({
        expected: worker.cursor,
        source: input.source ?? captured.source,
        operation: input.operation,
        profile: input.profile,
        caller: input.caller,
        input: input.input,
        nowMs: now(),
        requestId: requestId(),
        secret: randomBytes(32).toString("base64url"),
        files: input.files,
        readOnly: input.readOnly,
        tables: input.tables,
      });
      const after = currentAuthority();
      if (input.readOnly) {
        if (!sameCursor(after.cursor, worker.cursor))
          throw new DatasetChangedError("The Collection changed while dohc read it. Try again.");
        return {
          ...(input.profile === "bulk" ? { profile: input.profile } : {}),
          result: prepared.result,
          revision: worker.cursor.revision,
          replayed: false,
          ...(prepared.metrics ? { metrics: prepared.metrics } : {}),
          changesetBytes: 0,
        };
      }
      const refusal = input.refuseResult?.(prepared.result) ?? null;
      if (refusal !== null) {
        await worker.runtime.discard(prepared.proposalId);
        await recover(lane, input);
        throw new AppBackendRuntimeError(refusal);
      }
      const resultJson = boundedText(
        prepared.resultJson,
        operationLimits(DEFAULT_LIMITS, input.profile).resultBytes,
        "Operation result",
      );
      if (input.beforeCommit) {
        // A refusal here stops the worker below, which rolls the proposal back.
        await input.beforeCommit();
        currentAuthority();
      }
      const committed = options.journal.commitOperation({
        profile: input.profile,
        expected: worker.cursor,
        proposalId: prepared.proposalId,
        operation: input.operation,
        callerKey: input.callerKey,
        idempotencyKey: input.idempotencyKey,
        payloadSha256: input.payloadSha256,
        resultJson,
        changeset: prepared.changeset,
        changesetSha256: prepared.changesetSha256,
        attachedFileIds: prepared.attachedFileIds,
        authorize: () => standing(input),
        accountAndAttach: input.accountAndAttach,
        recordCommit:
          input.recordCommit &&
          ((commit) => input.recordCommit!({ ...commit, columns: prepared.columns })),
      });
      if (committed.kind === "replayed") {
        await worker.runtime.discard(prepared.proposalId);
        await recover(lane, input);
      } else {
        await worker.runtime.finalize({
          proposalId: prepared.proposalId,
          previousDigest: committed.event.previousDigest,
          ...committed.event.cursor,
          changesetSha256: committed.event.changesetSha256,
        });
        worker.cursor = committed.event.cursor;
      }
      currentAuthority();
      return {
        ...(input.profile === "bulk" ? { profile: input.profile } : {}),
        result:
          committed.kind === "committed" && committed.receipt.resultJson === resultJson
            ? prepared.result
            : JSON.parse(committed.receipt.resultJson),
        revision: committed.receipt.revision,
        replayed: committed.kind === "replayed",
        ...(prepared.metrics ? { metrics: prepared.metrics } : {}),
        changesetBytes: committed.kind === "replayed" ? 0 : prepared.changeset.byteLength,
      };
    } catch (error) {
      if (isAppBackendRuntimeError(error)) {
        try {
          currentAuthority();
        } catch (authorityError) {
          if (lane.worker) await stopWorker(lane);
          throw authorityError;
        }
        throw error;
      }
      // Closing rolls back any proposal. A durable host event remains and is replayed next time.
      if (lane.worker) await stopWorker(lane);
      currentAuthority();
      throw error;
    } finally {
      input.signal?.removeEventListener("abort", abort);
    }
  }

  /**
   * Runs rows in order in the worker, then saves them in one journal transaction.
   * Access is checked before the first row and around that transaction, not for each
   * row: until it commits, a row exists only in the worker's own copy.
   * The worker runs ahead of the journal until that commit, so it is stopped
   * unless every row it finished was saved. The next use reopens the saved records.
   */
  async function executeMany(
    lane: Lane,
    input: DatasetInvocationBatch,
    initialHead?: DatasetHead,
  ): Promise<DatasetBatchResult> {
    const captured = initialHead ?? head(input);
    if (!captured.active) throw inactive();
    const outcomes: DatasetRowOutcome[] = input.rows.map(() => ({ kind: "not_run" })),
      finished: { index: number; draft: OperationDraft; result: JsonValue }[] = [];
    const metrics = { statementCount: 0, rowsRead: 0 };
    let failure: unknown;
    const fail = (index: number, error: unknown) => {
      failure ??= error;
      outcomes[index] = { kind: "failed", message: errorMessage(error) };
    };
    let worker: Worker | undefined,
      changesetBytes = 0,
      // Whether the worker holds exactly the saved records.
      level = true,
      settled = false;
    const abort = () => {
      void worker?.runtime
        .abort(
          "dohc could not confirm whether these changes finished. Try again with the same idempotencyKeys.",
        )
        .catch(() => {});
    };
    const currentAuthority = () => {
      const current = head(input);
      if (!current.active || !sameAuthority(captured.cursor, current.cursor))
        throw new DatasetChangedError(
          "The Collection's rules changed. Reload the Collection. Then try again.",
        );
    };
    try {
      worker = warmWorker(lane, captured, input.tables) ?? (await recover(lane, input));
      currentAuthority();
      input.signal?.addEventListener("abort", abort, { once: true });
      const started = performance.now(),
        resultLimit = operationLimits(DEFAULT_LIMITS, input.profile).resultBytes;
      let cursor = worker.cursor,
        revision = cursor.revision,
        resultBytes = 0;
      const receiptKeys = options.journal.receiptKeys({
        scope: input.scope,
        callerKey: input.callerKey,
        idempotencyKeys: input.rows.map((row) => row.idempotencyKey),
        authorize: () => standing(input),
      });
      for (const [index, row] of input.rows.entries()) {
        if (
          index > 0 &&
          (performance.now() - started >= BATCH_MS ||
            resultBytes >= BATCH_RESULT_BYTES ||
            changesetBytes >= BATCH_CHANGE_BYTES)
        )
          break;
        assertOpen(input);
        try {
          const receipt = receiptKeys.has(row.idempotencyKey)
            ? options.journal.receipt({
                ...input,
                idempotencyKey: row.idempotencyKey,
                payloadSha256: row.payloadSha256,
                authorize: () => standing(input),
              })
            : null;
          if (receipt) {
            resultBytes += Buffer.byteLength(receipt.resultJson);
            outcomes[index] = {
              kind: "saved",
              result: JSON.parse(receipt.resultJson),
              revision: receipt.revision,
              replayed: true,
            };
            continue;
          }
        } catch (error) {
          // Only a key reused for other values is this row's own failure.
          if (!(error instanceof JournalError) || error.code !== "conflict") throw error;
          fail(index, error);
          continue;
        }
        if (row.failure !== undefined) {
          fail(index, row.failure);
          continue;
        }
        try {
          const refusedInput = input.refuseInput?.(row.input) ?? null;
          if (refusedInput !== null) throw new AppBackendRuntimeError(refusedInput);
          const prepared = await worker.runtime.prepare({
            expected: cursor,
            source: input.source ?? captured.source,
            operation: input.operation,
            profile: input.profile,
            caller: input.caller,
            input: row.input,
            nowMs: now(),
            requestId: requestId(),
            secret: randomBytes(32).toString("base64url"),
            files: row.files,
            readOnly: false,
            tables: input.tables,
          });
          metrics.statementCount += prepared.metrics?.statementCount ?? 0;
          metrics.rowsRead += prepared.metrics?.rowsRead ?? 0;
          const refusal = input.refuseResult?.(prepared.result) ?? null;
          if (refusal !== null) {
            await worker.runtime.discard(prepared.proposalId);
            throw new AppBackendRuntimeError(refusal);
          }
          const draft = options.journal.draftOperation({
            profile: input.profile,
            expected: cursor,
            proposalId: prepared.proposalId,
            operation: input.operation,
            callerKey: input.callerKey,
            idempotencyKey: row.idempotencyKey,
            payloadSha256: row.payloadSha256,
            resultJson: boundedText(prepared.resultJson, resultLimit, "Operation result"),
            changeset: prepared.changeset,
            changesetSha256: prepared.changesetSha256,
            attachedFileIds: prepared.attachedFileIds,
            accountAndAttach: row.accountAndAttach,
            recordCommit:
              input.recordCommit &&
              ((commit) => input.recordCommit!({ ...commit, columns: prepared.columns })),
          });
          const { event } = draft;
          await worker.runtime.finalize({
            proposalId: prepared.proposalId,
            previousDigest: event.previousDigest,
            ...event.cursor,
            changesetSha256: event.changesetSha256,
          });
          cursor = event.cursor;
          finished.push({ index, draft, result: prepared.result });
          resultBytes += Buffer.byteLength(event.resultJson);
          changesetBytes += event.changeset.byteLength;
        } catch (error) {
          if (isAppBackendRuntimeError(error)) {
            outcomes[index] = { kind: "refused", ...error.refusal };
            resultBytes += Buffer.byteLength(error.refusal.message);
            continue;
          }
          // The worker may be unusable now, but the rows before this one are complete drafts.
          standing(input);
          level = false;
          fail(index, error);
          break;
        }
      }
      if (finished.length) {
        if (input.beforeCommit) await input.beforeCommit();
        currentAuthority();
        const { saved, error } = options.journal.commitDrafts(
          finished.map(({ draft }) => draft),
          () => standing(input),
        );
        if (saved) revision = finished[saved - 1]!.draft.event.cursor.revision;
        for (const { index, draft, result } of finished.slice(0, saved))
          outcomes[index] = {
            kind: "saved",
            result,
            revision: draft.event.cursor.revision,
            replayed: false,
          };
        if (saved < finished.length) {
          currentAuthority();
          level = false;
          // Later rows were judged against a record that was never saved.
          const from = finished[saved]!.index;
          for (let index = from + 1; index < outcomes.length; index++) {
            const outcome = outcomes[index]!;
            if (outcome.kind !== "saved") outcomes[index] = { kind: "not_run" };
          }
          // Without an error, this row's key was saved meanwhile. Sending it again answers with that save.
          failure = error;
          if (error !== undefined) fail(from, error);
          changesetBytes = finished
            .slice(0, saved)
            .reduce((bytes, { draft }) => bytes + draft.event.changeset.byteLength, 0);
        } else if (level) worker.cursor = cursor;
      }
      currentAuthority();
      settled = level;
      return {
        rows: outcomes,
        revision,
        metrics,
        changesetBytes,
        ...(failure === undefined ? {} : { error: failure }),
      };
    } finally {
      input.signal?.removeEventListener("abort", abort);
      if (!settled && lane.worker) await stopWorker(lane);
    }
  }

  async function runSql(
    lane: Lane,
    input: DatasetSqlQuery,
    initialHead?: DatasetHead,
  ): Promise<PersistentSqlResult> {
    const captured = initialHead ?? head(input);
    if (!captured.active) throw inactive();
    let worker: Worker | undefined;
    const abort = () => {
      void worker?.runtime.abort("This SQL query stopped before it finished.").catch(() => {});
    };
    const currentAuthority = (): DatasetHead => {
      const current = head(input);
      if (!current.active || !sameAuthority(captured.cursor, current.cursor))
        throw new DatasetChangedError(
          "The Collection's rules changed. Reload the Collection. Then try again.",
        );
      return current;
    };
    try {
      worker = warmWorker(lane, captured, input.tables);
      if (!worker) {
        worker = await recover(lane, input);
        currentAuthority();
      }
      input.signal?.addEventListener("abort", abort, { once: true });
      const result = await worker.runtime.querySql({
        expected: worker.cursor,
        sql: input.sql,
        params: input.params,
        explain: input.explain,
        maxRows: input.maxRows,
      });
      const after = currentAuthority();
      if (!sameCursor(after.cursor, worker.cursor))
        throw new DatasetChangedError("The Collection changed while dohc read it. Try again.");
      return result;
    } catch (error) {
      if (
        error instanceof PersistentRuntimeError &&
        (error.code === "invalid_input" || error.code === "not_authorized")
      ) {
        currentAuthority();
        throw error;
      }
      if (lane.worker) await stopWorker(lane);
      currentAuthority();
      throw error;
    } finally {
      input.signal?.removeEventListener("abort", abort);
    }
  }

  /** Opens the lane's worker on the records as they were saved at `through`, replayed from the checkpoint before it. */
  async function openRestoreWorker(
    lane: Lane,
    input: DatasetAccess,
    through: DatasetCursor,
    recovery?: {
      before: DatasetCursor;
      snapshot: NonNullable<PersistentOpenInput["fieldRecovery"]>;
    },
  ): Promise<Worker> {
    await stopWorker(lane, true);
    const owner = await owned();
    await reserveWorker(lane, input);
    let directory: string | undefined, runtime: PersistentAppBackend | undefined;
    const authorize = () => {
      lane.lifecycle.signal.throwIfAborted();
      standing(input);
    };
    const read = async (record: Parameters<DatasetJournal["exportBlob"]>[0]["record"]) => {
      const bytes = new Uint8Array(record.byteLength);
      for (let offset = 0; offset < bytes.byteLength;) {
        const chunk = options.journal.exportBlob({ scope: input.scope, record, offset, authorize });
        if (!chunk.byteLength) throw new Error("This Collection's history is incomplete.");
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return bytes;
    };
    try {
      // Field recovery must start at the removal itself, never a newer materialization.
      const checkpoint = recovery
        ? options.journal.captureExport({
            scope: input.scope,
            authorize,
            capture: () => null,
          }).checkpoint
        : options.journal.checkpointBefore({
            scope: input.scope,
            revision: through.revision + 1,
            authorize,
          });
      if (
        !sameAuthority(checkpoint.cursor, through) ||
        (recovery && (!checkpoint.previous || !sameCursor(checkpoint.previous, recovery.before)))
      )
        throw new Error("This Collection's saved history is damaged.");
      directory = await owner.createDirectory();
      const checkpointPath = join(directory, "checkpoint.sqlite"),
        file = await open(checkpointPath, "wx", 0o600),
        hash = createHash("sha256");
      try {
        for (let offset = 0; offset < checkpoint.byteLength;) {
          const chunk = options.journal.exportBlob({
            scope: input.scope,
            record: checkpoint,
            offset,
            authorize,
          });
          hash.update(chunk);
          for (let written = 0; written < chunk.byteLength;) {
            const result = await file.write(chunk, written, chunk.byteLength - written, offset);
            if (!result.bytesWritten)
              throw new Error("dohc could not write this Collection's saved records. Try again.");
            written += result.bytesWritten;
            offset += result.bytesWritten;
          }
        }
      } finally {
        await file.close();
      }
      if (hash.digest("hex") !== checkpoint.sha256)
        throw new Error("This Collection's saved records are damaged.");
      authorize();
      runtime = await openPersistentAppBackend(
        {
          directory,
          checkpointPath,
          schemaSql: checkpoint.schemaSql,
          fieldRecovery: recovery?.snapshot,
          tables: parseDatasetRevision(JSON.parse(checkpoint.definitionJson)).definition.tables.map(
            (table) => table.sqlName,
          ),
          ownership: { root: owner.root, session: owner.session },
          scope: {
            workspaceId: checkpoint.cursor.workspaceId,
            datasetId: checkpoint.cursor.datasetId,
            hostEpoch: checkpoint.cursor.hostEpoch,
            approvedRevisionHash: checkpoint.cursor.approvedRevisionHash,
          },
          cursor: { revision: checkpoint.cursor.revision, digest: checkpoint.cursor.digest },
          databaseBytes: checkpoint.capacityBytes,
          signal: input.signal
            ? AbortSignal.any([input.signal, lane.lifecycle.signal])
            : lane.lifecycle.signal,
        },
        options.runtime,
      );
      const batch = createReplayBatch(runtime, authorize, read);
      let cursor = checkpoint.cursor;
      while (cursor.revision < through.revision) {
        const page = options.journal.exportPage({
          scope: input.scope,
          through,
          afterRevision: cursor.revision,
          authorize,
        });
        if (!page.length) throw new Error("This Collection's history is incomplete.");
        for (const record of page) {
          if (
            record.kind !== "event" ||
            !sameAuthority(record.cursor, cursor) ||
            record.cursor.revision !== cursor.revision + 1 ||
            record.previousDigest !== cursor.digest
          )
            throw new Error("This Collection's history is incomplete.");
          await batch.add(record);
          cursor = record.cursor;
        }
        await batch.flush();
      }
      if (!sameCursor(cursor, through)) throw new Error("This Collection's history is incomplete.");
      lane.worker = {
        runtime,
        directory,
        cursor: through,
        tables: [],
        readyAt: performance.now(),
      };
      return lane.worker;
    } catch (error) {
      await runtime?.close().catch(() => {});
      if (directory) await removeDirectory(directory);
      throw error;
    }
  }

  async function prepareMigration(
    lane: Lane,
    input: PreviewMigration,
  ): Promise<DatasetMigrationCandidate> {
    // Its reservations come before its worker, so the folder, and the startup
    // maintenance that reclaims stages nothing holds, must come before both.
    await owned();
    for (const previous of candidates.values())
      if (
        previous.result.expected.workspaceId === input.scope.workspaceId &&
        previous.result.expected.datasetId === input.scope.datasetId
      )
        await dropCandidate(previous);
    if (candidates.size + preparingCandidates >= 4)
      throw new Error(
        "Too many Collection changes are waiting for review. Discard one. Then try again.",
      );
    if (
      [...candidates.values()].some(
        (candidate) =>
          candidate.result.expected.workspaceId === input.scope.workspaceId &&
          candidate.result.expected.datasetId === input.scope.datasetId,
      )
    )
      throw new Error("This Collection already has a change waiting for review. Discard it first.");
    const captured = head(input);
    if (!captured.active || !sameCursor(captured.cursor, input.expected))
      throw new DatasetChangedError(
        "The Collection changed before this preview. Preview the change again.",
      );
    preparingCandidates++;
    let priorDirectory: string | undefined;
    let worker: Worker | undefined, directory: string | undefined;
    const reservations: CheckpointStage[] = [];
    const abort = () => {
      void worker?.runtime.abort("This preview stopped before it finished.").catch(() => {});
    };
    try {
      if (input.accountStage && !options.maintenanceStorage)
        throw new Error("Migration previews require host-lifetime storage accounting.");
      if (options.maintenanceStorage)
        for (let index = 0; index < (input.fieldRecovery ? 3 : 2); index++)
          reservations.push(
            options.journal.stageCheckpoint({
              scope: input.scope,
              expectedBytes: captured.capacityBytes,
              sha256: digest(`migration-preview-reservation-${randomUUID()}`),
              authorize: () => standing(input),
              account: options.maintenanceStorage.account,
            }),
          );
      const from = input.restoreThrough ?? captured.cursor;
      input.signal?.addEventListener("abort", abort, { once: true });
      if (input.fieldRecovery) {
        const { before, column } = input.fieldRecovery;
        worker = await openRestoreWorker(lane, input, before);
        standing(input);
        priorDirectory = await (await owned()).createDirectory();
        const path = join(priorDirectory, "prior.sqlite");
        const snapshot = await worker.runtime.snapshot(path);
        if (
          snapshot.path !== path ||
          snapshot.cursor.revision !== before.revision ||
          snapshot.cursor.digest !== before.digest
        )
          throw new Error("These records do not match the list before the field was removed.");
        // openRestoreWorker closes the first worker before reserving the next.
        worker = undefined;
        worker = await openRestoreWorker(lane, input, captured.cursor, {
          before,
          snapshot: {
            path,
            column,
            schemaSql: input.schemaSql,
            approvedRevisionHash: before.approvedRevisionHash,
            cursor: snapshot.cursor,
          },
        });
      } else
        worker = input.restoreThrough
          ? await openRestoreWorker(lane, input, input.restoreThrough)
          : await recover(lane, input);
      standing(input);
      directory = await (await owned()).createDirectory();
      const path = join(directory, "candidate.sqlite"),
        reportPath = join(directory, "report.jsonl");
      const migrated = await worker.runtime.migrateCheckpoint({
        path,
        reportPath,
        schemaSql: input.schemaSql,
        tables: input.newTables,
        migrationSql: input.migrationSql,
      });
      // A restore worker holds earlier records, so no later work may reuse it.
      if (input.restoreThrough || input.fieldRecovery) {
        worker = undefined;
        await stopWorker(lane);
      }
      if (priorDirectory) {
        await removeDirectory(priorDirectory);
        priorDirectory = undefined;
        if (options.maintenanceStorage) {
          options.journal.discardCheckpoint({
            stage: reservations[2]!,
            ...options.maintenanceStorage,
          });
          reservations.pop();
        }
      }
      if (
        migrated.path !== path ||
        !migrated.report ||
        migrated.cursor.revision !== from.revision ||
        migrated.cursor.digest !== from.digest
      )
        throw new Error("This preview does not match the Collection. Preview the change again.");
      const info = await lstat(path),
        reportInfo = await lstat(reportPath);
      if (
        !info.isFile() ||
        info.isSymbolicLink() ||
        info.size < 100 ||
        !reportInfo.isFile() ||
        reportInfo.isSymbolicLink() ||
        reportInfo.size !== migrated.report.bytes
      )
        throw new Error("This preview does not match the Collection. Preview the change again.");
      if (info.size > captured.capacityBytes)
        throw new Error(
          appBackendLimit(
            "Migration preview checkpoint",
            captured.capacityBytes,
            info.size,
            "bytes",
          ),
        );
      if (reportInfo.size > captured.capacityBytes)
        throw new Error(
          appBackendLimit(
            "Migration preview report",
            captured.capacityBytes,
            reportInfo.size,
            "bytes",
          ),
        );
      const hash = createHash("sha256"),
        file = await open(path, "r"),
        buffer = Buffer.alloc(1024 * 1024);
      try {
        for (let offset = 0; offset < info.size;) {
          standing(input);
          const result = await file.read(
            buffer,
            0,
            Math.min(buffer.length, info.size - offset),
            offset,
          );
          if (!result.bytesRead)
            throw new Error("dohc did not finish this preview. Preview the change again.");
          hash.update(buffer.subarray(0, result.bytesRead));
          offset += result.bytesRead;
        }
      } finally {
        await file.close();
      }
      standing(input);
      if (!sameCursor(head(input).cursor, captured.cursor))
        throw new DatasetChangedError(
          "The Collection changed during this preview. Preview the change again.",
        );
      const result: DatasetMigrationCandidate = {
        candidateId: randomUUID(),
        expected: { ...captured.cursor },
        approvedRevisionHash: input.approvedRevisionHash,
        checkpointSha256: hash.digest("hex"),
        changeSha256: datasetChangeDigest({
          revisionSha256: input.approvedRevisionHash,
          migrationSql: input.migrationSql,
        }),
        expiresAtMs: now() + 10 * 60_000,
        preview: {
          tables: migrated.report.tables,
          firstPage: readMigrationPreviewReportPage({ path: reportPath, limit: 100 }),
        },
        ...(input.restoreThrough ? { restore: { revision: input.restoreThrough.revision } } : {}),
        ...(input.fieldRecovery ? { restoredField: input.fieldRecovery.fieldId } : {}),
      };
      const candidate: Candidate = {
        result,
        authorityKey: input.authorityKey,
        directory,
        path,
        reportPath,
        capacityBytes: captured.capacityBytes,
        source: input.source,
        schemaSql: input.schemaSql,
        definitionJson: input.definitionJson,
        timer: undefined!,
        reservations: [...reservations],
      };
      candidate.timer = setTimeout(() => expireCandidate(candidate), 10 * 60_000);
      candidate.timer.unref();
      candidates.set(result.candidateId, candidate);
      directory = undefined;
      reservations.length = 0;
      return structuredClone(result);
    } catch (error) {
      if (lane.worker) await stopWorker(lane);
      standing(input);
      throw error;
    } finally {
      preparingCandidates--;
      input.signal?.removeEventListener("abort", abort);
      // A locked file keeps its own reservation until exclusive startup cleanup.
      // Still remove the other folder and preserve the original preparation error.
      async function removePreview(path: string | undefined) {
        if (!path) return true;
        try {
          await removeDirectory(path);
          return true;
        } catch (error) {
          reportMaintenanceError(lane.scope, error);
          return false;
        }
      }
      const priorRemoved = await removePreview(priorDirectory);
      const candidateRemoved = await removePreview(directory);
      if (options.maintenanceStorage)
        for (const [index, stage] of reservations.entries()) {
          if (index === 2 ? !priorRemoved : !candidateRemoved) continue;
          try {
            options.journal.discardCheckpoint({ stage, ...options.maintenanceStorage });
          } catch (error) {
            reportMaintenanceError(lane.scope, error);
          }
        }
    }
  }

  async function approveMigration(
    lane: Lane,
    input: DatasetMigrationApproval,
  ): Promise<DatasetCursor> {
    const candidate = findCandidate(input);
    if (candidate.result.checkpointSha256 !== input.checkpointSha256)
      throw new Error("This preview changed. Preview the change again.");
    if (candidate.committed) return { ...candidate.committed };
    candidate.busy = true;
    try {
      const result = await migrate(
        lane,
        {
          ...input,
          expected: candidate.result.expected,
          newTables: input.tables,
          source: candidate.source,
          schemaSql: candidate.schemaSql,
          definitionJson: candidate.definitionJson,
          approvedRevisionHash: candidate.result.approvedRevisionHash,
          migrationSql: "",
        },
        candidate.path,
        candidate.result.checkpointSha256,
        input.authorizeAfterCommit,
      );
      candidate.committed = result;
      await dropCandidate(candidate);
      return { ...result };
    } finally {
      candidate.busy = false;
    }
  }

  async function migrate(
    lane: Lane,
    input: DatasetMigration,
    candidatePath?: string,
    checkpointSha256?: string,
    authorizeAfterCommit?: () => void,
  ): Promise<DatasetCursor> {
    await cancelMaintenance(lane.scope);
    if (input.account && !input.accountStage)
      throw new Error("Dataset migration requires checkpoint staging quota accounting.");
    const captured = head(input);
    if (!captured.active || !sameCursor(captured.cursor, input.expected))
      throw new DatasetChangedError(
        "The Collection changed after you approved this change. Preview it again.",
      );
    let access: DatasetAccess = input;
    let worker: Worker | undefined, stage: CheckpointStage | undefined;
    const abort = () => {
      void worker?.runtime
        .abort("This Collection change stopped before it finished.")
        .catch(() => {});
    };
    try {
      let path = candidatePath;
      if (!path) {
        worker = await recover(lane, input);
        standing(input);
        input.signal?.addEventListener("abort", abort, { once: true });
        path = join(worker.directory, "migrated.sqlite");
        const migrated = await worker.runtime.migrateCheckpoint({
          path,
          schemaSql: input.schemaSql,
          tables: input.newTables,
          migrationSql: input.migrationSql,
        });
        if (
          migrated.path !== path ||
          migrated.cursor.revision !== captured.cursor.revision ||
          migrated.cursor.digest !== captured.cursor.digest
        )
          throw new Error(
            "The changed records do not match the Collection. Preview the change again.",
          );
      }
      const info = await lstat(path);
      if (!info.isFile() || info.size < 100)
        throw new Error(
          "The changed records do not match the Collection. Preview the change again.",
        );
      if (info.size > captured.capacityBytes)
        throw new Error(
          appBackendLimit(
            "Collection migration checkpoint",
            captured.capacityBytes,
            info.size,
            "bytes",
          ),
        );
      const file = await open(path, "r");
      try {
        const hash = createHash("sha256"),
          buffer = Buffer.alloc(1024 * 1024);
        for (let offset = 0; offset < info.size;) {
          standing(input);
          const read = await file.read(
            buffer,
            0,
            Math.min(buffer.byteLength, info.size - offset),
            offset,
          );
          if (!read.bytesRead)
            throw new Error(
              "dohc did not finish saving the changed records. Preview the change again.",
            );
          hash.update(buffer.subarray(0, read.bytesRead));
          offset += read.bytesRead;
        }
        const sha256 = hash.digest("hex");
        if (checkpointSha256 && sha256 !== checkpointSha256)
          throw new Error("This preview changed. Preview the change again.");
        stage = options.journal.stageCheckpoint({
          scope: input.scope,
          expectedBytes: info.size,
          sha256,
          authorize: () => standing(input),
          account: input.accountStage,
        });
        for (let index = 0, offset = 0; offset < info.size; index++) {
          const length = Math.min(buffer.byteLength, info.size - offset);
          let readBytes = 0;
          while (readBytes < length) {
            standing(input);
            const read = await file.read(buffer, readBytes, length - readBytes, offset + readBytes);
            if (!read.bytesRead)
              throw new Error(
                "dohc did not finish saving the changed records. Preview the change again.",
              );
            readBytes += read.bytesRead;
          }
          options.journal.appendCheckpointChunk({
            stage,
            index,
            bytes: buffer.subarray(0, length),
            authorize: () => standing(input),
          });
          offset += length;
        }
        stage = options.journal.sealCheckpoint({ stage, authorize: () => standing(input) });
      } finally {
        await file.close();
      }
      standing(input);
      const current = head(input);
      if (!current.active || !sameCursor(current.cursor, captured.cursor))
        throw new DatasetChangedError(
          "The Collection changed while dohc applied this change. Preview it again.",
        );
      const committed = options.journal.transitionCheckpoint({
        approvalAgent: input.approvalAgent,
        expected: captured.cursor,
        hostEpoch: captured.cursor.hostEpoch,
        approvedRevisionHash: input.approvedRevisionHash,
        source: input.source,
        schemaSql: input.schemaSql,
        definitionJson: input.definitionJson,
        checkpoint: stage,
        capacityBytes: captured.capacityBytes,
        authorize: () => standing(input),
        account: input.account,
      });
      stage = undefined;
      // Once saved, cancellation during worker shutdown cannot undo the change.
      access = { ...input, signal: undefined, authorize: authorizeAfterCommit ?? input.authorize };
      await stopWorker(lane);
      const after = head(access);
      if (!after.active || !sameCursor(after.cursor, committed))
        throw new Error("The Collection's rules changed after this change. Reload the Collection.");
      return committed;
    } catch (error) {
      // An uncertain journal commit is resolved on the next recovery, never rerun here.
      if (stage) {
        // Revocation preserves the reservation for owner cleanup instead of bypassing authority.
        try {
          options.journal.discardCheckpoint({
            stage,
            authorize: () => standing(input),
            account: input.accountStage,
          });
        } catch {}
      }
      if (lane.worker) await stopWorker(lane);
      standing(access);
      throw error;
    } finally {
      input.signal?.removeEventListener("abort", abort);
    }
  }

  function enqueue<T>(
    input: DatasetAccess,
    bytes: number,
    work: (lane: Lane, initialHead?: DatasetHead) => Promise<T>,
    receipt?: ReceiptKey,
  ): Promise<T> {
    standing(input);
    const admittedHead = head(input, receipt);
    const key = JSON.stringify(input.scope);
    let lane = lanes.get(key);
    const account = lane?.account ?? options.accountOf?.(input.scope) ?? "";
    refuseWaiting(account, bytes);
    if (!lane) {
      lane = {
        scope: input.scope,
        account,
        lifecycle: new AbortController(),
        queue: [],
        active: false,
        idleSince: 0,
      };
      lanes.set(key, lane);
    }
    if (lane.queue.length + Number(lane.active) >= 64)
      throw tooMuchWork("This Collection has too much work waiting. Try again in a moment.");
    if (lane.idle) {
      clearTimeout(lane.idle);
      lane.idle = undefined;
    }
    const target = lane;
    let immediateHead: DatasetHead | undefined = target.active ? undefined : admittedHead;
    return new Promise<T>((resolve, reject) => {
      const leave = (error: unknown) => {
        const index = target.queue.indexOf(job);
        if (index < 0) return;
        target.queue.splice(index, 1);
        clearTimeout(job.timeout);
        input.signal?.removeEventListener("abort", job.abort);
        reject(error);
      };
      const job: Job = {
        bytes,
        deadline: performance.now() + queueMs,
        signal: input.signal,
        abort: () => leave(input.signal!.reason),
        timeout: setTimeout(() => leave(waitedTooLong()), queueMs),
        resolve: (result) => resolve(result as T),
        reject,
        work: async () => {
          const reused = immediateHead;
          immediateHead = undefined;
          if (!reused) standing(input);
          return work(target, reused);
        },
      };
      input.signal?.addEventListener("abort", job.abort, { once: true });
      target.queue.push(job);
      pump(target);
      immediateHead = undefined;
    });
  }

  function pump(lane: Lane): void {
    if (lane.active || closed) return;
    const job = lane.queue.shift();
    if (!job) {
      if (lane.worker) {
        lane.idleSince = performance.now();
        lane.idle = setTimeout(() => {
          lane.active = true;
          lane.done = (async () => {
            try {
              await maintainMaterialization(lane);
              await stopWorker(lane);
            } finally {
              lane.active = false;
              pump(lane);
            }
          })();
          // close observes cleanup failures; timers must not reject without a handler.
          void lane.done.catch(() => {});
        }, idleMs);
        lane.idle.unref();
        turns.idle();
      } else if (!lane.stopping) {
        const key = JSON.stringify(lane.scope);
        if (lanes.get(key) === lane) lanes.delete(key);
      }
      return;
    }
    clearTimeout(job.timeout);
    job.signal?.removeEventListener("abort", job.abort);
    lane.active = true;
    lane.admission = { bytes: job.bytes, deadline: job.deadline, waiting: !lane.worker };
    lane.done = (async () => {
      let settle = () => {};
      try {
        const result = await job.work();
        settle = () => job.resolve(result);
        if (
          options.maintenanceStorage &&
          lane.worker &&
          !blockedMaintenance.has(JSON.stringify(lane.scope)) &&
          lane.worker.cursor.revision >= (lane.nextMaterializationRevision ?? materializationEvents)
        ) {
          settle();
          // Capture an immutable cache, then let foreground work continue during its staging.
          await new Promise<void>((resolve) => setImmediate(resolve));
          await maintainMaterialization(lane);
        }
      } catch (error) {
        settle = () => job.reject(error);
      }
      lane.admission = undefined;
      try {
        if (!lane.worker) turns.release(lane);
        else if (turns.turnOver(lane)) {
          // This job is over, so its caller does not wait for the worker to stop.
          settle();
          await stopWorker(lane);
        }
      } finally {
        lane.active = false;
        pump(lane);
        settle();
      }
    })();
    // close observes a cleanup failure. It is not the caller's.
    void lane.done.catch(() => {});
  }

  function migrationInput(raw: DatasetMigration): DatasetMigration {
    const input: DatasetMigration = {
      ...raw,
      scope: copyScope(raw.scope),
      expected: {
        ...copyScope(raw.expected),
        hostEpoch: raw.expected.hostEpoch,
        approvedRevisionHash: raw.expected.approvedRevisionHash,
        revision: raw.expected.revision,
        digest: raw.expected.digest,
      },
      tables: approvedTables(raw.tables),
      newTables: approvedTables(raw.newTables),
      source: boundedText(raw.source, DEFAULT_LIMITS.sourceBytes, "Collection source"),
      schemaSql: boundedText(raw.schemaSql, DEFAULT_LIMITS.sourceBytes, "Collection schema"),
      definitionJson: boundedText(raw.definitionJson, 256 * 1024, "Collection definition"),
      migrationSql: boundedText(raw.migrationSql, DEFAULT_LIMITS.sourceBytes, "Migration SQL"),
    };
    if (
      !/^[a-f0-9]{64}$/.test(input.approvedRevisionHash) ||
      input.expected.workspaceId !== input.scope.workspaceId ||
      input.expected.datasetId !== input.scope.datasetId
    )
      throw new Error("Invalid migration authority.");
    JSON.parse(input.definitionJson);
    return input;
  }
  function candidateInput<T extends DatasetMigrationCandidateAccess>(raw: T): T {
    return {
      ...raw,
      scope: copyScope(raw.scope),
      tables: approvedTables(raw.tables),
      candidateId: boundedText(raw.candidateId, 128, "Migration candidate"),
      authorityKey: boundedText(raw.authorityKey, 4096, "Migration authority"),
    };
  }
  async function retireMigrationCandidates(scope: DatasetScope): Promise<void> {
    const key = copyScope(scope);
    for (const candidate of candidates.values())
      if (
        candidate.result.expected.workspaceId === key.workspaceId &&
        candidate.result.expected.datasetId === key.datasetId
      ) {
        candidate.reservations.length = 0;
        await dropCandidate(candidate);
      }
  }
  // A host that can give its folder now has it held, and old workers removed,
  // before anyone can stage work. One that can't yet gets it at the first worker.
  const root = await options.directory().catch(() => null);
  if (root !== null) await own(root);
  return {
    /** Called only after durable dataset deletion reclaimed all checkpoint reservations. */
    retireMigrationCandidates,
    /** With `restoreThrough`, the candidate holds the records saved at that earlier cursor instead of running SQL. */
    prepareMigration(raw: PreviewMigration): Promise<DatasetMigrationCandidate> {
      try {
        const through = raw.restoreThrough ?? raw.fieldRecovery?.before;
        if (
          through &&
          (through.workspaceId !== raw.scope.workspaceId ||
            through.datasetId !== raw.scope.datasetId ||
            !Number.isSafeInteger(through.revision) ||
            through.revision >= raw.expected.revision)
        )
          throw new Error("Invalid restore point.");
        const input = {
          ...migrationInput(raw),
          authorityKey: boundedText(raw.authorityKey, 4096, "Migration authority"),
          ...(raw.fieldRecovery
            ? { fieldRecovery: structuredClone(raw.fieldRecovery) }
            : through
              ? { restoreThrough: { ...through } }
              : {}),
        };
        return enqueue(
          input,
          Buffer.byteLength(
            JSON.stringify([
              input.source,
              input.schemaSql,
              input.definitionJson,
              input.migrationSql,
            ]),
          ),
          (lane) => prepareMigration(lane, input),
        );
      } catch (error) {
        return Promise.reject(error);
      }
    },
    approveMigration(raw: DatasetMigrationApproval): Promise<DatasetCursor> {
      try {
        const input = candidateInput(raw);
        return enqueue(input, 1024, (lane) => approveMigration(lane, input));
      } catch (error) {
        return Promise.reject(error);
      }
    },
    migrationPreviewPage(
      raw: DatasetMigrationCandidateAccess & { after?: string; limit?: number },
    ): MigrationPreviewReportPage {
      const input = candidateInput(raw),
        candidate = findCandidate(input);
      const page = readMigrationPreviewReportPage({
        path: candidate.reportPath,
        after: raw.after,
        limit: raw.limit,
      });
      standing(input);
      return page;
    },
    async discardMigration(raw: DatasetMigrationCandidateAccess): Promise<void> {
      const input = candidateInput(raw),
        candidate = findCandidate(input, false);
      return enqueue(input, 1024, async () => {
        standing(input);
        await dropCandidate(candidate);
      });
    },
    invoke(raw: DatasetInvocation): Promise<DatasetInvocationResult> {
      try {
        const filesJson = boundedFiles(raw.files);
        const callerJson = boundedText(
          JSON.stringify(raw.caller),
          DEFAULT_LIMITS.inputBytes,
          "Caller",
        );
        const inputJson = boundedText(
          JSON.stringify(raw.input),
          operationLimits(DEFAULT_LIMITS, raw.profile).inputBytes,
          "Operation input",
        );
        const source =
          raw.source === undefined
            ? undefined
            : boundedText(raw.source, DEFAULT_LIMITS.sourceBytes, "Operation source");
        const bytes =
          Buffer.byteLength(filesJson) +
          Buffer.byteLength(callerJson) +
          Buffer.byteLength(inputJson) +
          (source === undefined ? 0 : Buffer.byteLength(source));
        // Copy bounded request data before retaining anything in a queue.
        const input: DatasetInvocation = {
          ...raw,
          ...(source === undefined ? {} : { source }),
          scope: copyScope(raw.scope),
          tables: approvedTables(raw.tables),
          caller: JSON.parse(callerJson),
          input: JSON.parse(inputJson),
          files: JSON.parse(filesJson),
        };
        boundedText(input.operation, 64, "Operation");
        boundedText(input.callerKey, 1024, "Caller key");
        boundedText(input.idempotencyKey, 128, "Retry key");
        return enqueue(
          input,
          bytes,
          (lane, initialHead) => execute(lane, input, initialHead),
          input.readOnly ? undefined : input,
        );
      } catch (error) {
        return Promise.reject(error);
      }
    },
    /** Saves many rows in one turn and one commit. Rows it had no time for answer `not_run`. */
    invokeMany(raw: DatasetInvocationBatch): Promise<DatasetBatchResult> {
      try {
        const callerJson = boundedText(
          JSON.stringify(raw.caller),
          DEFAULT_LIMITS.inputBytes,
          "Caller",
        );
        const source =
          raw.source === undefined
            ? undefined
            : boundedText(raw.source, DEFAULT_LIMITS.sourceBytes, "Operation source");
        let bytes = Buffer.byteLength(callerJson) + (source ? Buffer.byteLength(source) : 0);
        // Copy bounded request data before retaining anything in a queue.
        const rows = raw.rows.map((row) => {
          const filesJson = boundedFiles(row.files),
            inputJson = boundedText(
              JSON.stringify(row.input),
              operationLimits(DEFAULT_LIMITS, raw.profile).inputBytes,
              "Operation input",
            );
          boundedText(row.idempotencyKey, 128, "Retry key");
          bytes += Buffer.byteLength(filesJson) + Buffer.byteLength(inputJson);
          return { ...row, input: JSON.parse(inputJson), files: JSON.parse(filesJson) };
        });
        const input: DatasetInvocationBatch = {
          ...raw,
          ...(source === undefined ? {} : { source }),
          scope: copyScope(raw.scope),
          tables: approvedTables(raw.tables),
          caller: JSON.parse(callerJson),
          rows,
        };
        boundedText(input.operation, 64, "Operation");
        boundedText(input.callerKey, 1024, "Caller key");
        return enqueue(input, bytes, (lane, initialHead) => executeMany(lane, input, initialHead));
      } catch (error) {
        return Promise.reject(error);
      }
    },
    querySql(raw: DatasetSqlQuery): Promise<PersistentSqlResult> {
      try {
        const sql = boundedText(raw.sql, DEFAULT_LIMITS.sourceBytes, "SQL query");
        const paramsJson = boundedText(
          JSON.stringify(raw.params ?? []),
          DEFAULT_LIMITS.inputBytes,
          "SQL parameters",
        );
        const input: DatasetSqlQuery = {
          ...raw,
          scope: copyScope(raw.scope),
          tables: approvedTables(raw.tables),
          sql,
          params: JSON.parse(paramsJson),
        };
        const bytes = Buffer.byteLength(sql) + Buffer.byteLength(paramsJson);
        return enqueue(input, bytes, (lane, initialHead) => runSql(lane, input, initialHead));
      } catch (error) {
        return Promise.reject(error);
      }
    },
    migrate(raw: DatasetMigration): Promise<DatasetCursor> {
      try {
        const input = migrationInput(raw);
        const bytes = Buffer.byteLength(
          JSON.stringify([
            input.scope,
            input.expected,
            input.tables,
            input.newTables,
            input.source,
            input.schemaSql,
            input.definitionJson,
            input.migrationSql,
          ]),
        );
        return enqueue(input, bytes, (lane) => migrate(lane, input));
      } catch (error) {
        return Promise.reject(error);
      }
    },
    /** Called after the authority has durably deleted the dataset. */
    async retire(raw: DatasetScope): Promise<void> {
      const scope = copyScope(raw),
        key = JSON.stringify(scope),
        lane = lanes.get(key);
      reopenWaits.delete(key);
      if (lane) lane.lifecycle.abort(deleted());
      await cancelMaintenance(scope);
      if (!lane) {
        await retireMigrationCandidates(scope);
        return;
      }
      if (lane.idle) {
        clearTimeout(lane.idle);
        lane.idle = undefined;
      }
      for (const job of lane.queue.splice(0)) {
        clearTimeout(job.timeout);
        job.signal?.removeEventListener("abort", job.abort);
        job.reject(deleted());
      }
      if (lane.active && lane.worker)
        await lane.worker.runtime.abort("This Collection was permanently deleted.").catch(() => {});
      await lane.done;
      if (lane.idle) clearTimeout(lane.idle);
      await stopWorker(lane);
      if (lanes.get(key) === lane) lanes.delete(key);
      await retireMigrationCandidates(scope);
    },
    async close(): Promise<void> {
      closed = true;
      for (const lane of lanes.values()) {
        lane.lifecycle.abort(
          new Error("dohc closed this workspace's Collections. Open the workspace again."),
        );
        if (lane.idle) clearTimeout(lane.idle);
        if (lane.active && lane.worker)
          void lane.worker.runtime
            .abort("dohc closed this workspace's Collections. Open the workspace again.")
            .catch(() => {});
        for (const job of lane.queue.splice(0)) {
          clearTimeout(job.timeout);
          job.signal?.removeEventListener("abort", job.abort);
          job.reject(
            new Error("dohc closed this workspace's Collections. Open the workspace again."),
          );
        }
      }
      const results = await Promise.allSettled(
        [...lanes.values()].map(async (lane) => {
          await lane.done;
          await stopWorker(lane);
        }),
      );
      for (const task of maintenance.values())
        task.cancel.abort(
          new Error("dohc closed this workspace's Collections. Open the workspace again."),
        );
      await Promise.all([...maintenance.values()].map((task) => task.done));
      const candidateResults = await Promise.allSettled(
        [...candidates.values()].map(dropCandidate),
      );
      const cleanupResults = await Promise.allSettled([...candidateCleanup]);
      await acquiring?.catch(() => undefined);
      lanes.clear();
      ownership?.close();
      const failed = results.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      if (failed) throw failed.reason;
      const cleanupFailed = [...candidateResults, ...cleanupResults].find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      if (cleanupFailed) throw cleanupFailed.reason;
    },
  };
}
