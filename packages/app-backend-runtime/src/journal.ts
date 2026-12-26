import {
  parseApprovalAgent,
  type ApprovalAgent,
} from "@dohc/security-contract/approval-provenance";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  APP_BACKEND_BULK_LIMITS,
  AppBackendLimitError,
  appBackendLimit,
} from "@dohc/security-contract/app-backend";
import {
  createCheckpointStorage,
  type CheckpointStage,
  type CheckpointStageAllocation,
  type ReclaimCheckpointStagesInput,
} from "./checkpoint-storage.js";
export type { CheckpointStage, CheckpointStageAllocation } from "./checkpoint-storage.js";

export interface JournalDb {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...parameters: unknown[]): Record<string, unknown> | undefined;
    all(...parameters: unknown[]): Array<Record<string, unknown>>;
    run(...parameters: unknown[]): { changes: number | bigint };
  };
}
const preparedStatements = new WeakMap<
  DatabaseSync,
  Map<string, ReturnType<JournalDb["prepare"]>>
>();
/** Caches statements per `DatabaseSync` connection; pass only fixed, bounded SQL strings. */
export function preparedStatement(db: JournalDb, sql: string): ReturnType<JournalDb["prepare"]> {
  if (!(db instanceof DatabaseSync)) return db.prepare(sql);
  let cache = preparedStatements.get(db);
  if (!cache) {
    cache = new Map();
    preparedStatements.set(db, cache);
  }
  let statement = cache.get(sql);
  if (!statement) {
    statement = db.prepare(sql);
    cache.set(sql, statement);
  }
  return statement;
}
export interface DatasetScope {
  workspaceId: string;
  datasetId: string;
}
export interface DatasetCursor extends DatasetScope {
  hostEpoch: string;
  approvedRevisionHash: string;
  revision: number;
  digest: string;
}
export interface DatasetHead {
  cursor: DatasetCursor;
  active: boolean;
  source: string;
  schemaSql: string;
  definitionJson: string;
  capacityBytes: number;
  checkpointSha256: string;
  /** Read with the head when asked for: the retry's saved result, or null. */
  receipt?: JournalReceipt | null;
}
export interface JournalEvent {
  cursor: DatasetCursor;
  previousDigest: string;
  proposalId: string;
  operation: string;
  callerKey: string;
  idempotencyKey: string;
  payloadSha256: string;
  resultJson: string;
  changeset: Uint8Array;
  changesetSha256: string;
  attachedFileIds: readonly string[];
  recordedAtMs: number;
}
export interface ReceiptKey {
  callerKey: string;
  idempotencyKey: string;
  payloadSha256: string;
}
export interface JournalReceipt {
  revision: number;
  payloadSha256: string;
  resultJson: string;
}
/** Disposable replay acceleration at an already committed cursor. Never part of export history. */
export interface JournalMaterialization {
  cursor: DatasetCursor;
  checkpointId: string;
  byteLength: number;
  sha256: string;
}
export interface MaterializationAllocation {
  bytes: number;
  stagedCreditBytes: number;
  releasedBytes: number;
}
/** A `conflict` for a retry key that already saved different values. The relay tells it apart by this text. */
export const RETRY_KEY_USED = "This retry key was already used for different values.";

export class JournalError extends Error {
  constructor(
    readonly code: "conflict" | "invalid" | "inactive" | "corrupt",
    message: string,
  ) {
    super(message);
    this.name = "JournalError";
  }
}
type Authorize = () => unknown;
/** Rolls back a batch at a row whose retry key was saved after the row ran. */
const ALREADY_SAVED = new JournalError("conflict", "This change is already saved.");
/** A read that wrote would skip the host's write checks, so it fails and its read transaction rolls back. */
export function readOnly(db: JournalDb, readTransaction: <T>(run: () => T) => T) {
  const changes = () => preparedStatement(db, "SELECT total_changes() AS n").get()!.n;
  return <T>(run: () => T): T =>
    readTransaction(() => {
      const before = changes(),
        result = run();
      if (changes() !== before) throw new Error("A Collection read tried to write.");
      return result;
    });
}
/** Who approved a revision's rules. A deleted account's id is cleared, and its role stays. */
export interface DatasetApprover {
  userId: string | null;
  role: "owner" | "admin";
  approvedAtMs: number;
}
export function readDatasetApprover(
  db: JournalDb,
  key: DatasetScope,
  approvedRevisionHash: string,
): DatasetApprover | null {
  const row = db
    .prepare(
      "SELECT user_id,role,approved_at_ms FROM dohc_dataset_approvers WHERE workspace_id=? AND dataset_id=? AND approved_revision_hash=?",
    )
    .get(key.workspaceId, key.datasetId, approvedRevisionHash);
  return row
    ? {
        userId: row.user_id === null ? null : String(row.user_id),
        role: row.role === "admin" ? "admin" : "owner",
        approvedAtMs: Number(row.approved_at_ms),
      }
    : null;
}
export function recordDatasetApprover(
  db: JournalDb,
  key: DatasetScope,
  approvedRevisionHash: string,
  approver: DatasetApprover,
): void {
  db.prepare(
    `INSERT INTO dohc_dataset_approvers VALUES(?,?,?,?,?,?) ON CONFLICT(workspace_id,dataset_id,approved_revision_hash)
    DO UPDATE SET user_id=excluded.user_id,role=excluded.role,approved_at_ms=excluded.approved_at_ms`,
  ).run(
    key.workspaceId,
    key.datasetId,
    approvedRevisionHash,
    approver.userId,
    approver.role,
    approver.approvedAtMs,
  );
}
/** Whether two exports name the same record. Who approved a revision can change while it is read. */
export function sameJournalRecord(a: JournalExportRecord, b: JournalExportRecord): boolean {
  return (
    JSON.stringify({ ...a, approvedBy: undefined }) ===
    JSON.stringify({ ...b, approvedBy: undefined })
  );
}
export interface JournalOptions {
  db: JournalDb;
  /** Must run the synchronous callback inside the host's authoritative transaction. */
  transaction: <T>(run: () => T) => T;
  /** Runs a read that writes nothing, such as a deferred BEGIN. Defaults to `transaction`. */
  readTransaction?: <T>(run: () => T) => T;
  nowMs?: () => number;
  maxEventBytes?: number;
  maxCheckpointBytes?: number;
  maxPageBytes?: number;
}
export interface InitializeDatasetInput {
  approvalAgent?: ApprovalAgent | null;
  scope: DatasetScope;
  hostEpoch: string;
  approvedRevisionHash: string;
  source: string;
  schemaSql: string;
  definitionJson: string;
  checkpoint: Uint8Array | CheckpointStage;
  capacityBytes?: number;
  authorize: Authorize;
  account?: (
    allocation: Readonly<{ bytes: number; capacityBytes: number; stagedCreditBytes: number }>,
  ) => unknown;
}
export interface CommitOperationInput {
  profile?: "bulk";
  expected: DatasetCursor;
  proposalId: string;
  operation: string;
  callerKey: string;
  idempotencyKey: string;
  payloadSha256: string;
  resultJson: string;
  changeset: Uint8Array;
  changesetSha256: string;
  attachedFileIds: readonly string[];
  recordedAtMs?: number;
  authorize: Authorize;
  /** The host validates and accounts attachments here, using the same transaction. */
  accountAndAttach?: (
    allocation: Readonly<{ revision: number; bytes: number; attachedFileIds: readonly string[] }>,
  ) => unknown;
  /** The host records what the commit changed here, using the same transaction. A receipt replay never reaches it. */
  recordCommit?: (commit: Readonly<JournalCommit>) => unknown;
}
/** One change's finished event, not saved yet. A later draft can name its cursor as `expected`. */
export interface OperationDraft {
  readonly event: JournalEvent;
  readonly storageBytes: number;
  readonly accountAndAttach?: CommitOperationInput["accountAndAttach"];
  readonly recordCommit?: CommitOperationInput["recordCommit"];
}
export interface JournalCommit {
  cursor: DatasetCursor;
  changeset: Uint8Array;
}
export interface TransitionCheckpointInput extends Omit<
  InitializeDatasetInput,
  "scope" | "account"
> {
  expected: DatasetCursor;
  /** Trusted, schema-validated checkpoint without a worker's private cursor marker. */
  checkpoint: Uint8Array | CheckpointStage;
  account?: (
    allocation: Readonly<{
      bytes: number;
      capacityBytes: number;
      capacityDeltaBytes: number;
      cursor: DatasetCursor;
      stagedCreditBytes: number;
    }>,
  ) => unknown;
}
export type JournalExportRecord =
  | ({ kind: "event"; byteLength: number } & Omit<JournalEvent, "changeset">)
  | {
      kind: "checkpoint";
      cursor: DatasetCursor;
      previous: DatasetCursor | null;
      source: string;
      schemaSql: string;
      definitionJson: string;
      approvalAgent?: ApprovalAgent | null;
      approvedBy?: DatasetApprover;
      recordedAtMs?: number;
      capacityBytes: number;
      byteLength: number;
      sha256: string;
    };
export interface JournalExportCapture<T> {
  cursor: DatasetCursor;
  checkpoint: Extract<JournalExportRecord, { kind: "checkpoint" }>;
  captured: T;
}
export interface DatasetJournal {
  materialization(input: {
    scope: DatasetScope;
    authorize: Authorize;
  }): JournalMaterialization | null;
  materializationBlob(input: {
    scope: DatasetScope;
    cache: JournalMaterialization;
    offset: number;
    length?: number;
    authorize: Authorize;
  }): Uint8Array | null;
  cacheMaterialization(input: {
    expected: DatasetCursor;
    checkpoint: CheckpointStage;
    authorize: Authorize;
    account?: (allocation: Readonly<MaterializationAllocation>) => unknown;
  }): JournalMaterialization;
  /** Reject admission for a permanently deleted dataset, including after restart. */
  assertNotDeleted(scope: DatasetScope, authorize: Authorize): void;
  /** The cleanup callback runs inside the deletion transaction, before private data is removed. */
  destroy(input: { expected: DatasetCursor; authorize: Authorize; cleanup?: () => unknown }): void;
  stageCheckpoint(input: {
    scope: DatasetScope;
    expectedBytes: number;
    sha256: string;
    authorize: Authorize;
    account?: (allocation: Readonly<CheckpointStageAllocation>) => unknown;
  }): CheckpointStage;
  appendCheckpointChunk(input: {
    stage: CheckpointStage;
    index: number;
    bytes: Uint8Array;
    authorize: Authorize;
  }): void;
  sealCheckpoint(input: { stage: CheckpointStage; authorize: Authorize }): CheckpointStage;
  sealMaterializationCheckpoint(input: {
    stage: CheckpointStage;
    authorize: Authorize;
  }): Promise<CheckpointStage>;
  discardCheckpoint(input: {
    stage: CheckpointStage;
    authorize: Authorize;
    account?: (allocation: Readonly<CheckpointStageAllocation>) => unknown;
  }): void;
  checkpointStages(input: {
    workspaceId: string;
    after?: string;
    limit?: number;
    authorize: Authorize;
  }): CheckpointStage[];
  /** Startup only, while the host exclusively owns the store and has admitted no operations. */
  reclaimCheckpointStages(input: ReclaimCheckpointStagesInput): {
    reclaimed: number;
    after: string | undefined;
  };
  captureExport<T>(input: {
    scope: DatasetScope;
    authorize: Authorize;
    capture(cursor: DatasetCursor): T;
  }): JournalExportCapture<T>;
  exportPage(input: {
    scope: DatasetScope;
    through: DatasetCursor;
    afterRevision: number;
    limit?: number;
    authorize: Authorize;
  }): JournalExportRecord[];
  exportBlob(input: {
    scope: DatasetScope;
    record: JournalExportRecord;
    offset: number;
    length?: number;
    authorize: Authorize;
  }): Uint8Array;
  /** The latest saved checkpoint below `revision`, which replays forward to any revision before it. */
  checkpointBefore(input: {
    scope: DatasetScope;
    revision: number;
    authorize: Authorize;
  }): Extract<JournalExportRecord, { kind: "checkpoint" }>;
  initialize(input: InitializeDatasetInput): DatasetCursor;
  transitionCheckpoint(input: TransitionCheckpointInput): DatasetCursor;
  /** Activate a fenced head on a fresh host epoch without discarding its retry lineage. */
  claimInactiveCheckpoint(input: TransitionCheckpointInput): DatasetCursor;
  head(scope: DatasetScope, authorize: Authorize, receipt?: ReceiptKey): DatasetHead;
  receipt(input: {
    scope: DatasetScope;
    callerKey: string;
    idempotencyKey: string;
    payloadSha256: string;
    authorize: Authorize;
  }): JournalReceipt | null;
  /** The operation a caller's key committed, without replaying its result. */
  receiptOperation(input: {
    scope: DatasetScope;
    callerKey: string;
    idempotencyKey: string;
    authorize: Authorize;
  }): { operation: string; approvedRevisionHash: string } | null;
  /**
   * Which of these keys already have a receipt, looked up together. It says
   * only that one exists: `receipt` checks it against its event and payload.
   */
  receiptKeys(input: {
    scope: DatasetScope;
    callerKey: string;
    idempotencyKeys: readonly string[];
    authorize: Authorize;
  }): Set<string>;
  commitOperation(
    input: CommitOperationInput,
  ):
    | { kind: "committed"; receipt: JournalReceipt; event: JournalEvent }
    | { kind: "replayed"; receipt: JournalReceipt };
  draftOperation(input: Omit<CommitOperationInput, "authorize">): OperationDraft;
  /**
   * Save drafts in order in one transaction, each with its own event and receipt.
   * When one cannot be saved, the ones before it are, and `error` says why. Saves
   * nothing and throws when the transaction itself fails, or when `authorize` does.
   * That runs before the first draft and again after the last, before the commit.
   */
  commitDrafts(
    drafts: readonly OperationDraft[],
    authorize: Authorize,
  ): { saved: number; error?: unknown };
  /** The cursor the Collection had at `revision`, or null when its history no longer reaches back to it. */
  cursorAt(input: {
    scope: DatasetScope;
    revision: number;
    authorize: Authorize;
  }): DatasetCursor | null;
  events(input: {
    scope: DatasetScope;
    after: DatasetCursor;
    limit?: number;
    byteLimit?: number;
    authorize: Authorize;
  }): { events: JournalEvent[]; head: DatasetCursor };
  checkpoint(input: { scope: DatasetScope; revision?: number; authorize: Authorize }): {
    cursor: DatasetCursor;
    bytes: Uint8Array;
    sha256: string;
    source: string;
    schemaSql: string;
    definitionJson: string;
  };
  /** Permanently stop writes from this host epoch. Recovery reads remain authorized separately. */
  fence(input: { expected: DatasetCursor; authorize: Authorize }): DatasetCursor;
}

const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const invalid = (message: string): never => {
  throw new JournalError("invalid", message);
};
const corrupt = (message: string): never => {
  throw new JournalError("corrupt", message);
};
function text(value: string, max = 4096): string {
  if (typeof value !== "string" || !value || value.includes("\0") || Buffer.byteLength(value) > max)
    invalid("Invalid journal text.");
  return value;
}
function digest(value: string): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value))
    invalid("Invalid journal digest.");
  return value;
}
function integer(value: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    invalid("Invalid journal number.");
  return value;
}
function copyBytes(value: Uint8Array, max: number, label: string): Uint8Array {
  if (!(value instanceof Uint8Array)) invalid(`Invalid ${label.toLowerCase()}.`);
  if (value.byteLength > max)
    throw new AppBackendLimitError(appBackendLimit(label, max, value.byteLength, "bytes"));
  return new Uint8Array(value);
}
function scope(value: DatasetScope): DatasetScope {
  return Object.freeze({ workspaceId: text(value.workspaceId), datasetId: text(value.datasetId) });
}
function cursor(value: DatasetCursor): DatasetCursor {
  return Object.freeze({
    ...scope(value),
    hostEpoch: text(value.hostEpoch, 256),
    approvedRevisionHash: digest(value.approvedRevisionHash),
    revision: integer(value.revision),
    digest: digest(value.digest),
  });
}
function sameIdentity(a: DatasetCursor, b: DatasetCursor): boolean {
  return (
    a.workspaceId === b.workspaceId &&
    a.datasetId === b.datasetId &&
    a.hostEpoch === b.hostEpoch &&
    a.approvedRevisionHash === b.approvedRevisionHash
  );
}
function sameCursor(a: DatasetCursor, b: DatasetCursor): boolean {
  return sameIdentity(a, b) && a.revision === b.revision && a.digest === b.digest;
}
function synchronous(fn: Function): void {
  if (typeof fn !== "function" || fn.constructor.name === "AsyncFunction")
    invalid("Journal callbacks must be synchronous.");
}
function callback<T>(fn: () => T): T {
  synchronous(fn);
  const result = fn();
  if (
    result !== null &&
    (typeof result === "object" || typeof result === "function") &&
    "then" in result
  )
    invalid("Journal callbacks must be synchronous.");
  return result;
}
function fileIds(value: readonly string[]): readonly string[] {
  if (
    !Array.isArray(value) ||
    value.length > 64 ||
    value.some((id) => typeof id !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(id)) ||
    new Set(value).size !== value.length
  )
    invalid("Invalid attachment references.");
  return Object.freeze([...value].sort());
}
function eventHash(
  event: Omit<JournalEvent, "cursor" | "changeset"> & { cursor: Omit<DatasetCursor, "digest"> },
): string {
  const c = event.cursor;
  return hash(
    JSON.stringify([
      "dohc-dataset-event-v1",
      c.workspaceId,
      c.datasetId,
      c.hostEpoch,
      c.approvedRevisionHash,
      c.revision,
      event.previousDigest,
      event.proposalId,
      event.operation,
      event.callerKey,
      event.idempotencyKey,
      event.payloadSha256,
      hash(event.resultJson),
      event.changesetSha256,
      event.attachedFileIds,
      event.recordedAtMs,
    ]),
  );
}
function checkpointHash(
  c: Omit<DatasetCursor, "digest">,
  checkpointSha256: string,
  source: string,
  schemaSql: string,
  definitionJson: string,
  capacityBytes: number,
  previous: DatasetCursor | null,
): string {
  return hash(
    JSON.stringify([
      "dohc-dataset-checkpoint-v1",
      c.workspaceId,
      c.datasetId,
      c.hostEpoch,
      c.approvedRevisionHash,
      c.revision,
      previous
        ? [
            previous.workspaceId,
            previous.datasetId,
            previous.hostEpoch,
            previous.approvedRevisionHash,
            previous.revision,
            previous.digest,
          ]
        : null,
      checkpointSha256,
      hash(source),
      hash(schemaSql),
      hash(definitionJson),
      capacityBytes,
    ]),
  );
}
export const JOURNAL_RECORD_BYTES = 2 * APP_BACKEND_BULK_LIMITS.resultBytes + 64 * 1024;

export function journalEventStorageBytes(
  expected: DatasetCursor,
  metadata: Omit<JournalEvent, "cursor" | "previousDigest" | "changeset">,
  changesetBytes: number,
): number {
  return (
    changesetBytes +
    Buffer.byteLength(JSON.stringify([expected, metadata])) +
    Buffer.byteLength(
      JSON.stringify([
        expected.workspaceId,
        expected.datasetId,
        metadata.callerKey,
        metadata.idempotencyKey,
        metadata.payloadSha256,
        metadata.resultJson,
      ]),
    ) +
    1024
  );
}

function resultText(value: string, limit = 256 * 1024): string {
  if (typeof value !== "string") invalid("A Collection action must return JSON.");
  const used = Buffer.byteLength(value);
  if (used > limit) invalid(appBackendLimit("Collection action result", limit, used, "bytes"));
  try {
    JSON.parse(value);
  } catch {
    invalid("A Collection action must return JSON.");
  }
  return value;
}
type StoredHead = DatasetHead & {
  checkpointId: string;
  checkpointSha256: string;
  checkpointCursor: DatasetCursor;
  checkpointPrevious: DatasetCursor | null;
};

/** The host owns authorization and durability. This module never accepts caller-supplied authority. */
export function createDatasetJournal(options: JournalOptions): DatasetJournal {
  const { db, transaction, readTransaction = transaction } = options,
    now = options.nowMs ?? Date.now;
  synchronous(transaction);
  synchronous(readTransaction);
  const maxEvent = integer(options.maxEventBytes ?? 16 * 1024 * 1024, 1024, 128 * 1024 * 1024);
  const maxCheckpoint = integer(
    options.maxCheckpointBytes ?? 128 * 1024 * 1024,
    4096,
    1024 * 1024 * 1024,
  );
  const maxPage = integer(options.maxPageBytes ?? 32 * 1024 * 1024, maxEvent, 256 * 1024 * 1024);
  const tx = <T>(run: () => T): T => callback(() => transaction(() => callback(run)));
  const checkpoints = createCheckpointStorage(db, transaction, maxCheckpoint);
  tx(() =>
    db.exec(`
    CREATE TABLE IF NOT EXISTS dohc_dataset_deletions (
      workspace_id TEXT NOT NULL,dataset_id TEXT NOT NULL,host_epoch TEXT NOT NULL,approved_revision_hash TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK(revision>=0),digest TEXT NOT NULL,deleted_at_ms INTEGER NOT NULL CHECK(deleted_at_ms>=0),
      PRIMARY KEY(workspace_id,dataset_id)) STRICT;
    CREATE TABLE IF NOT EXISTS dohc_dataset_journals (
      workspace_id TEXT NOT NULL,dataset_id TEXT NOT NULL,host_epoch TEXT NOT NULL,approved_revision_hash TEXT NOT NULL,
      source TEXT NOT NULL,schema_sql TEXT NOT NULL,definition_json TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>=0),digest TEXT NOT NULL,
      active INTEGER NOT NULL CHECK(active IN (0,1)),capacity_bytes INTEGER NOT NULL CHECK(capacity_bytes>=4096),
      checkpoint_id TEXT NOT NULL,checkpoint_sha256 TEXT NOT NULL,checkpoint_revision INTEGER NOT NULL CHECK(checkpoint_revision>=0),
      checkpoint_digest TEXT NOT NULL,checkpoint_previous_json TEXT,
      PRIMARY KEY(workspace_id,dataset_id)) STRICT;
    CREATE TABLE IF NOT EXISTS dohc_dataset_events (
      workspace_id TEXT NOT NULL,dataset_id TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>0),previous_digest TEXT NOT NULL,digest TEXT NOT NULL,
      host_epoch TEXT NOT NULL,approved_revision_hash TEXT NOT NULL,proposal_id TEXT NOT NULL,operation TEXT NOT NULL,
      caller_key TEXT NOT NULL,idempotency_key TEXT NOT NULL,payload_sha256 TEXT NOT NULL,result_json TEXT NOT NULL,
      changeset BLOB NOT NULL,changeset_sha256 TEXT NOT NULL,attached_file_ids TEXT NOT NULL,recorded_at_ms INTEGER NOT NULL,
      storage_bytes INTEGER NOT NULL CHECK(storage_bytes>0),PRIMARY KEY(workspace_id,dataset_id,revision),
      UNIQUE(workspace_id,dataset_id,caller_key,idempotency_key)) STRICT;
    CREATE TABLE IF NOT EXISTS dohc_dataset_receipts (
      workspace_id TEXT NOT NULL,dataset_id TEXT NOT NULL,caller_key TEXT NOT NULL,idempotency_key TEXT NOT NULL,
      payload_sha256 TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>0),result_json TEXT NOT NULL,
      PRIMARY KEY(workspace_id,dataset_id,caller_key,idempotency_key)) STRICT;
    CREATE TABLE IF NOT EXISTS dohc_dataset_approval_provenance (
      workspace_id TEXT NOT NULL, dataset_id TEXT NOT NULL, revision INTEGER NOT NULL,
      approved_revision_hash TEXT NOT NULL, agent_json TEXT NOT NULL,
      PRIMARY KEY(workspace_id,dataset_id,revision)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_dataset_approval_hash ON dohc_dataset_approval_provenance(workspace_id,dataset_id,approved_revision_hash);
    CREATE TABLE IF NOT EXISTS dohc_dataset_approvers (
      workspace_id TEXT NOT NULL, dataset_id TEXT NOT NULL, approved_revision_hash TEXT NOT NULL,
      user_id TEXT, role TEXT NOT NULL CHECK(role IN('owner','admin')), approved_at_ms INTEGER NOT NULL,
      PRIMARY KEY(workspace_id,dataset_id,approved_revision_hash)) STRICT;
    CREATE TABLE IF NOT EXISTS dohc_dataset_checkpoint_times (
      workspace_id TEXT NOT NULL,dataset_id TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>=0),
      recorded_at_ms INTEGER NOT NULL CHECK(recorded_at_ms>=0),
      PRIMARY KEY(workspace_id,dataset_id,revision)) STRICT;
    CREATE TABLE IF NOT EXISTS dohc_dataset_checkpoint_history (
      workspace_id TEXT NOT NULL,dataset_id TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>=0),
      cursor_json TEXT NOT NULL,previous_json TEXT,source TEXT NOT NULL,schema_sql TEXT NOT NULL,definition_json TEXT NOT NULL,
      capacity_bytes INTEGER NOT NULL,checkpoint_id TEXT NOT NULL,checkpoint_sha256 TEXT NOT NULL,
      PRIMARY KEY(workspace_id,dataset_id,revision)) STRICT;
    CREATE TABLE IF NOT EXISTS dohc_dataset_materializations (
      workspace_id TEXT NOT NULL,dataset_id TEXT NOT NULL,cursor_json TEXT NOT NULL,checkpoint_id TEXT NOT NULL,
      byte_length INTEGER NOT NULL CHECK(byte_length>=0),sha256 TEXT NOT NULL,storage_bytes INTEGER NOT NULL CHECK(storage_bytes>=0),
      PRIMARY KEY(workspace_id,dataset_id)) STRICT;`),
  );
  const stmt = (sql: string) => preparedStatement(db, sql);
  const readTx = readOnly(db, readTransaction),
    read = <T>(run: () => T): T => callback(() => readTx(() => callback(run)));
  // Bounded per-journal cache of verified immutable checkpoint metadata (max 16 datasets, <= ~8 MiB worst case).
  type VerifiedHead = {
    head: Omit<StoredHead, "cursor" | "active">;
    checkpointPreviousJson: string | null;
  };
  const verifiedHeads = new Map<string, VerifiedHead>();
  function notDeleted(key: DatasetScope): void {
    if (
      stmt("SELECT 1 FROM dohc_dataset_deletions WHERE workspace_id=? AND dataset_id=?").get(
        key.workspaceId,
        key.datasetId,
      )
    )
      throw new JournalError("inactive", "This Collection was permanently deleted.");
  }
  function storedHead(key: DatasetScope): StoredHead {
    notDeleted(key);
    const row =
      stmt(`SELECT workspace_id,dataset_id,host_epoch,approved_revision_hash,source,schema_sql,definition_json,revision,digest,active,
      capacity_bytes,checkpoint_id,checkpoint_sha256,checkpoint_revision,checkpoint_digest,checkpoint_previous_json FROM dohc_dataset_journals WHERE workspace_id=? AND dataset_id=?`).get(
        key.workspaceId,
        key.datasetId,
      );
    if (!row) throw new JournalError("conflict", "This Collection is not set up yet.");
    const cacheKey = `${key.workspaceId}\0${key.datasetId}`;
    const cached = verifiedHeads.get(cacheKey);
    try {
      const headCursor = cursor({
        ...key,
        hostEpoch: String(row.host_epoch),
        approvedRevisionHash: String(row.approved_revision_hash),
        revision: Number(row.revision),
        digest: String(row.digest),
      });
      if (
        cached &&
        row.host_epoch === cached.head.checkpointCursor.hostEpoch &&
        row.approved_revision_hash === cached.head.checkpointCursor.approvedRevisionHash &&
        row.source === cached.head.source &&
        row.schema_sql === cached.head.schemaSql &&
        row.definition_json === cached.head.definitionJson &&
        Number(row.capacity_bytes) === cached.head.capacityBytes &&
        row.checkpoint_id === cached.head.checkpointId &&
        row.checkpoint_sha256 === cached.head.checkpointSha256 &&
        Number(row.checkpoint_revision) === cached.head.checkpointCursor.revision &&
        row.checkpoint_digest === cached.head.checkpointCursor.digest &&
        row.checkpoint_previous_json === cached.checkpointPreviousJson
      ) {
        if (cached.head.checkpointCursor.revision > headCursor.revision)
          return corrupt("This Collection's saved rules are damaged.");
        return { ...cached.head, cursor: headCursor, active: row.active === 1 };
      }
      const checkpointPreviousJson =
        row.checkpoint_previous_json === null ? null : String(row.checkpoint_previous_json);
      const immutable: Omit<StoredHead, "cursor" | "active"> = {
        source: text(String(row.source), 256 * 1024),
        schemaSql: text(String(row.schema_sql), 256 * 1024),
        definitionJson: resultText(String(row.definition_json)),
        capacityBytes: integer(Number(row.capacity_bytes), 4096),
        checkpointId: text(String(row.checkpoint_id), 256),
        checkpointSha256: digest(String(row.checkpoint_sha256)),
        checkpointCursor: cursor({
          ...key,
          hostEpoch: headCursor.hostEpoch,
          approvedRevisionHash: headCursor.approvedRevisionHash,
          revision: Number(row.checkpoint_revision),
          digest: String(row.checkpoint_digest),
        }),
        checkpointPrevious:
          checkpointPreviousJson === null ? null : cursor(JSON.parse(checkpointPreviousJson)),
      };
      const previous = immutable.checkpointPrevious,
        current = immutable.checkpointCursor;
      if (
        current.revision > headCursor.revision ||
        (previous
          ? previous.workspaceId !== key.workspaceId ||
            previous.datasetId !== key.datasetId ||
            previous.revision + 1 !== current.revision
          : current.revision !== 0) ||
        checkpointHash(
          current,
          immutable.checkpointSha256,
          immutable.source,
          immutable.schemaSql,
          immutable.definitionJson,
          immutable.capacityBytes,
          previous,
        ) !== current.digest
      )
        return corrupt("This Collection's saved rules are damaged.");
      if (verifiedHeads.size >= 16) verifiedHeads.delete(verifiedHeads.keys().next().value!);
      verifiedHeads.set(cacheKey, { head: immutable, checkpointPreviousJson });
      return { ...immutable, cursor: headCursor, active: row.active === 1 };
    } catch {
      return corrupt("This Collection's saved state is damaged.");
    }
  }
  function active(head: StoredHead) {
    if (!head.active)
      throw new JournalError(
        "inactive",
        "This host stopped accepting changes to this Collection. Its owner can publish its app again to finish moving it, or finish restoring it from its recovery file.",
      );
  }
  function readEvent(key: DatasetScope, revision: number): JournalEvent {
    const size = db
      .prepare(`SELECT storage_bytes,length(changeset)+length(CAST(result_json AS BLOB))+length(CAST(attached_file_ids AS BLOB))+
      length(CAST(caller_key AS BLOB))+length(CAST(proposal_id AS BLOB))+length(CAST(operation AS BLOB))+length(CAST(idempotency_key AS BLOB)) AS actual_bytes
      FROM dohc_dataset_events WHERE workspace_id=? AND dataset_id=? AND revision=?`)
      .get(key.workspaceId, key.datasetId, revision);
    if (
      !size ||
      !Number.isSafeInteger(size.storage_bytes) ||
      Number(size.storage_bytes) > maxEvent ||
      Number(size.actual_bytes) > Number(size.storage_bytes)
    )
      return corrupt("A saved change in this Collection's history is damaged.");
    const row = db
      .prepare(
        "SELECT * FROM dohc_dataset_events WHERE workspace_id=? AND dataset_id=? AND revision=?",
      )
      .get(key.workspaceId, key.datasetId, revision);
    if (!row) return corrupt("A saved change is missing from this Collection's history.");
    try {
      const event: JournalEvent = {
        cursor: cursor({
          ...key,
          hostEpoch: String(row.host_epoch),
          approvedRevisionHash: String(row.approved_revision_hash),
          revision: Number(row.revision),
          digest: String(row.digest),
        }),
        previousDigest: digest(String(row.previous_digest)),
        proposalId: text(String(row.proposal_id), 256),
        operation: text(String(row.operation), 256),
        callerKey: text(String(row.caller_key), 1024),
        idempotencyKey: text(String(row.idempotency_key), 128),
        payloadSha256: digest(String(row.payload_sha256)),
        resultJson: resultText(String(row.result_json), APP_BACKEND_BULK_LIMITS.resultBytes),
        changeset: copyBytes(row.changeset as Uint8Array, maxEvent, "Collection change"),
        changesetSha256: digest(String(row.changeset_sha256)),
        attachedFileIds: fileIds(JSON.parse(String(row.attached_file_ids))),
        recordedAtMs: integer(Number(row.recorded_at_ms)),
      };
      if (
        hash(event.changeset) !== event.changesetSha256 ||
        eventHash(event) !== event.cursor.digest
      )
        return corrupt("A saved change in this Collection's history does not match its checksum.");
      return event;
    } catch {
      return corrupt("A saved change in this Collection's history is damaged.");
    }
  }
  function receiptEvent(
    key: DatasetScope,
    callerKey: string,
    idempotencyKey: string,
  ): JournalEvent | null {
    const row = stmt(
      "SELECT payload_sha256,revision,result_json FROM dohc_dataset_receipts WHERE workspace_id=? AND dataset_id=? AND caller_key=? AND idempotency_key=?",
    ).get(key.workspaceId, key.datasetId, callerKey, idempotencyKey);
    if (!row) return null;
    const event = readEvent(key, Number(row.revision));
    if (
      event.callerKey !== callerKey ||
      event.idempotencyKey !== idempotencyKey ||
      event.payloadSha256 !== row.payload_sha256 ||
      event.resultJson !== row.result_json
    )
      return corrupt("This retry's saved result does not match the Collection's history.");
    return event;
  }
  function readReceipt(
    key: DatasetScope,
    callerKey: string,
    idempotencyKey: string,
    payloadSha256: string,
  ): JournalReceipt | null {
    const event = receiptEvent(key, callerKey, idempotencyKey);
    if (!event) return null;
    if (event.payloadSha256 !== payloadSha256) throw new JournalError("conflict", RETRY_KEY_USED);
    return {
      revision: event.cursor.revision,
      payloadSha256: event.payloadSha256,
      resultJson: event.resultJson,
    };
  }
  function draftOperation(input: Omit<CommitOperationInput, "authorize">): OperationDraft {
    const expected = cursor(input.expected),
      proposalId = text(input.proposalId, 256),
      operation = text(input.operation, 256),
      callerKey = text(input.callerKey, 1024),
      idempotencyKey = text(input.idempotencyKey, 128);
    const payloadSha256 = digest(input.payloadSha256),
      resultJson = resultText(
        input.resultJson,
        input.profile === "bulk" ? APP_BACKEND_BULK_LIMITS.resultBytes : undefined,
      ),
      changeset = copyBytes(input.changeset, maxEvent, "Collection change"),
      changesetSha256 = digest(input.changesetSha256);
    const attachedFileIds = fileIds(input.attachedFileIds),
      recordedAtMs = integer(input.recordedAtMs ?? now()),
      accountAndAttach = input.accountAndAttach,
      recordCommit = input.recordCommit;
    if (accountAndAttach) synchronous(accountAndAttach);
    if (recordCommit) synchronous(recordCommit);
    if (hash(changeset) !== changesetSha256) invalid("This change does not match its checksum.");
    const metadata = {
      proposalId,
      operation,
      callerKey,
      idempotencyKey,
      payloadSha256,
      resultJson,
      changesetSha256,
      attachedFileIds,
      recordedAtMs,
    };
    const storageBytes = journalEventStorageBytes(expected, metadata, changeset.byteLength);
    if (storageBytes > maxEvent)
      invalid(appBackendLimit("Collection change", maxEvent, storageBytes, "bytes"));
    const event: JournalEvent = {
      ...metadata,
      previousDigest: expected.digest,
      changeset,
      cursor: { ...expected, revision: integer(expected.revision + 1, 1), digest: "" },
    };
    event.cursor = cursor({ ...event.cursor, digest: eventHash(event) });
    return { event, storageBytes, accountAndAttach, recordCommit };
  }
  /**
   * Saves a draft inside the caller's transaction, or answers the receipt its key already has.
   * The caller authorizes before this. `authorize` runs again once the host has accounted for it.
   */
  function saveDraft(draft: OperationDraft, authorize?: Authorize): JournalReceipt | null {
    const { event, storageBytes, accountAndAttach, recordCommit } = draft,
      { attachedFileIds, changeset, previousDigest } = event,
      { revision } = event.cursor;
    const h = storedHead(event.cursor);
    active(h);
    if (!sameIdentity(event.cursor, h.cursor))
      throw new JournalError("conflict", "The Collection's rules or host changed. Try again.");
    const receipt = readReceipt(
      event.cursor,
      event.callerKey,
      event.idempotencyKey,
      event.payloadSha256,
    );
    if (receipt) return receipt;
    assertCursor({ ...event.cursor, revision: revision - 1, digest: previousDigest }, h.cursor);
    if (attachedFileIds.length && !accountAndAttach)
      invalid("Attachment commit requires host validation.");
    if (accountAndAttach)
      callback(() =>
        accountAndAttach(Object.freeze({ revision, bytes: storageBytes, attachedFileIds })),
      );
    if (authorize) callback(authorize);
    stmt("INSERT INTO dohc_dataset_events VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
      event.cursor.workspaceId,
      event.cursor.datasetId,
      revision,
      previousDigest,
      event.cursor.digest,
      event.cursor.hostEpoch,
      event.cursor.approvedRevisionHash,
      event.proposalId,
      event.operation,
      event.callerKey,
      event.idempotencyKey,
      event.payloadSha256,
      event.resultJson,
      changeset,
      event.changesetSha256,
      JSON.stringify(attachedFileIds),
      event.recordedAtMs,
      storageBytes,
    );
    if (recordCommit)
      callback(() => recordCommit(Object.freeze({ cursor: event.cursor, changeset })));
    stmt("INSERT INTO dohc_dataset_receipts VALUES(?,?,?,?,?,?,?)").run(
      event.cursor.workspaceId,
      event.cursor.datasetId,
      event.callerKey,
      event.idempotencyKey,
      event.payloadSha256,
      revision,
      event.resultJson,
    );
    const updated =
      stmt(`UPDATE dohc_dataset_journals SET revision=?,digest=? WHERE workspace_id=? AND dataset_id=?
      AND revision=? AND digest=? AND host_epoch=? AND approved_revision_hash=? AND active=1`).run(
        revision,
        event.cursor.digest,
        event.cursor.workspaceId,
        event.cursor.datasetId,
        revision - 1,
        previousDigest,
        event.cursor.hostEpoch,
        event.cursor.approvedRevisionHash,
      );
    if (Number(updated.changes) !== 1)
      throw new JournalError(
        "conflict",
        "The Collection changed while dohc saved this change. Try again.",
      );
    return null;
  }
  function assertCursor(wanted: DatasetCursor, actual: DatasetCursor) {
    if (!sameCursor(wanted, actual))
      throw new JournalError("conflict", "The Collection changed. Try again.");
  }
  function checkpointBytes(
    key: DatasetScope,
    checkpointId: string,
    sha256: string,
    authorize: Authorize,
  ): Uint8Array {
    const manifest = checkpoints.info(key, checkpointId),
      bytes = new Uint8Array(manifest.expectedBytes),
      hash = createHash("sha256");
    for (let offset = 0; offset < bytes.byteLength; offset += manifest.chunkSize) {
      callback(authorize);
      const chunk = checkpoints.read(key, checkpointId, offset, manifest.chunkSize);
      bytes.set(chunk, offset);
      hash.update(chunk);
    }
    if (manifest.sha256 !== sha256 || hash.digest("hex") !== sha256)
      return corrupt("This Collection's saved records are damaged.");
    return bytes;
  }
  function recordApproval(at: DatasetCursor, value: ApprovalAgent | null | undefined) {
    if (value !== undefined)
      db.prepare("INSERT INTO dohc_dataset_approval_provenance VALUES(?,?,?,?,?)").run(
        at.workspaceId,
        at.datasetId,
        at.revision,
        at.approvedRevisionHash,
        JSON.stringify(parseApprovalAgent(value)),
      );
  }
  function recordCheckpointTime(at: DatasetCursor) {
    db.prepare("INSERT INTO dohc_dataset_checkpoint_times VALUES(?,?,?,?)").run(
      at.workspaceId,
      at.datasetId,
      at.revision,
      integer(now()),
    );
  }
  function exportRecord(key: DatasetScope, revision: number): JournalExportRecord {
    const h = storedHead(key);
    const checkpoint =
      revision === h.checkpointCursor.revision
        ? {
            cursor_json: JSON.stringify(h.checkpointCursor),
            previous_json:
              h.checkpointPrevious === null ? null : JSON.stringify(h.checkpointPrevious),
            source: h.source,
            schema_sql: h.schemaSql,
            definition_json: h.definitionJson,
            capacity_bytes: h.capacityBytes,
            checkpoint_sha256: h.checkpointSha256,
            checkpoint_id: h.checkpointId,
          }
        : db
            .prepare(`SELECT cursor_json,previous_json,source,schema_sql,definition_json,capacity_bytes,checkpoint_sha256,checkpoint_id
          FROM dohc_dataset_checkpoint_history WHERE workspace_id=? AND dataset_id=? AND revision=?`)
            .get(key.workspaceId, key.datasetId, revision);
    if (checkpoint) {
      const current = cursor(JSON.parse(String(checkpoint.cursor_json))),
        previous =
          checkpoint.previous_json === null
            ? null
            : cursor(JSON.parse(String(checkpoint.previous_json)));
      const source = text(String(checkpoint.source), 256 * 1024),
        schemaSql = text(String(checkpoint.schema_sql), 256 * 1024),
        definitionJson = resultText(String(checkpoint.definition_json));
      const manifest = checkpoints.info(key, String(checkpoint.checkpoint_id));
      const capacityBytes = integer(Number(checkpoint.capacity_bytes), 4096),
        byteLength = integer(manifest.expectedBytes, 0, maxCheckpoint),
        sha256 = digest(String(checkpoint.checkpoint_sha256));
      if (manifest.sha256 !== sha256)
        return corrupt("This Collection's saved records are damaged, so dohc cannot export it.");
      if (
        current.workspaceId !== key.workspaceId ||
        current.datasetId !== key.datasetId ||
        current.revision !== revision ||
        (previous
          ? previous.revision + 1 !== revision ||
            previous.workspaceId !== key.workspaceId ||
            previous.datasetId !== key.datasetId
          : revision !== 0) ||
        checkpointHash(
          current,
          sha256,
          source,
          schemaSql,
          definitionJson,
          capacityBytes,
          previous,
        ) !== current.digest
      )
        return corrupt("This Collection's saved records are damaged, so dohc cannot export it.");
      const approval = db
        .prepare(
          "SELECT agent_json FROM dohc_dataset_approval_provenance WHERE workspace_id=? AND dataset_id=? AND revision=? AND approved_revision_hash=?",
        )
        .get(key.workspaceId, key.datasetId, current.revision, current.approvedRevisionHash);
      const time = db
        .prepare(
          "SELECT recorded_at_ms FROM dohc_dataset_checkpoint_times WHERE workspace_id=? AND dataset_id=? AND revision=?",
        )
        .get(key.workspaceId, key.datasetId, current.revision);
      const approver = readDatasetApprover(db, key, current.approvedRevisionHash);
      return {
        kind: "checkpoint",
        cursor: current,
        previous,
        source,
        schemaSql,
        definitionJson,
        capacityBytes,
        byteLength,
        sha256,
        ...(time ? { recordedAtMs: integer(Number(time.recorded_at_ms)) } : {}),
        ...(approval
          ? { approvalAgent: parseApprovalAgent(JSON.parse(String(approval.agent_json))) }
          : {}),
        ...(approver ? { approvedBy: approver } : {}),
      };
    }
    const row = db
      .prepare(`SELECT workspace_id,dataset_id,revision,previous_digest,digest,host_epoch,approved_revision_hash,proposal_id,operation,
        caller_key,idempotency_key,payload_sha256,result_json,changeset_sha256,attached_file_ids,recorded_at_ms,length(changeset) AS byte_length
        FROM dohc_dataset_events WHERE workspace_id=? AND dataset_id=? AND revision=?`)
      .get(key.workspaceId, key.datasetId, revision);
    if (!row) return corrupt("This Collection's history is incomplete, so dohc cannot export it.");
    const event: Omit<JournalEvent, "changeset"> = {
      cursor: cursor({
        ...key,
        hostEpoch: String(row.host_epoch),
        approvedRevisionHash: String(row.approved_revision_hash),
        revision,
        digest: String(row.digest),
      }),
      previousDigest: digest(String(row.previous_digest)),
      proposalId: text(String(row.proposal_id), 256),
      operation: text(String(row.operation), 256),
      callerKey: text(String(row.caller_key), 1024),
      idempotencyKey: text(String(row.idempotency_key), 128),
      payloadSha256: digest(String(row.payload_sha256)),
      resultJson: resultText(String(row.result_json), APP_BACKEND_BULK_LIMITS.resultBytes),
      changesetSha256: digest(String(row.changeset_sha256)),
      attachedFileIds: fileIds(JSON.parse(String(row.attached_file_ids))),
      recordedAtMs: integer(Number(row.recorded_at_ms)),
    };
    if (eventHash(event) !== event.cursor.digest)
      return corrupt(
        "A saved change in this Collection's history is damaged, so dohc cannot export it.",
      );
    return { ...event, kind: "event", byteLength: integer(Number(row.byte_length), 0, maxEvent) };
  }
  function materializationRow(key: DatasetScope) {
    return db
      .prepare("SELECT * FROM dohc_dataset_materializations WHERE workspace_id=? AND dataset_id=?")
      .get(key.workspaceId, key.datasetId);
  }
  function materializationRelease(key: DatasetScope): number {
    const row = materializationRow(key);
    return row ? integer(Number(row.storage_bytes), 0, maxCheckpoint + 1024 * 1024) : 0;
  }
  function removeMaterialization(key: DatasetScope) {
    const row = materializationRow(key);
    if (!row) return;
    checkpoints.removeMaterialization(key, String(row.checkpoint_id));
    db.prepare(
      "DELETE FROM dohc_dataset_materializations WHERE workspace_id=? AND dataset_id=?",
    ).run(key.workspaceId, key.datasetId);
  }
  function assertCommittedPrefix(expected: DatasetCursor, h: StoredHead): void {
    if (
      !sameIdentity(expected, h.cursor) ||
      expected.revision < h.checkpointCursor.revision ||
      expected.revision > h.cursor.revision
    )
      throw new JournalError(
        "conflict",
        "The Collection changed while dohc saved its records. Try again.",
      );
    assertCursor(
      expected,
      expected.revision === h.checkpointCursor.revision
        ? h.checkpointCursor
        : exportRecord(expected, expected.revision).cursor,
    );
  }
  function readMaterialization(key: DatasetScope, h: StoredHead): JournalMaterialization | null {
    const row = materializationRow(key);
    if (!row) return null;
    // Cache damage is recoverable. Authorization and authority checks happen outside this fallback.
    try {
      const current = cursor(JSON.parse(String(row.cursor_json))),
        checkpointId = text(String(row.checkpoint_id), 256);
      assertCommittedPrefix(current, h);
      const manifest = checkpoints.info(key, checkpointId),
        byteLength = integer(Number(row.byte_length), 0, h.capacityBytes),
        sha256 = digest(String(row.sha256));
      if (manifest.expectedBytes !== byteLength || manifest.sha256 !== sha256) return null;
      return { cursor: current, checkpointId, byteLength, sha256 };
    } catch {
      return null;
    }
  }
  return {
    materialization(input) {
      const key = scope(input.scope);
      return read(() => {
        callback(input.authorize);
        const h = storedHead(key);
        active(h);
        return readMaterialization(key, h);
      });
    },
    materializationBlob(input) {
      const key = scope(input.scope),
        cache = structuredClone(input.cache),
        offset = integer(input.offset),
        length = integer(input.length ?? 1024 * 1024, 1, 1024 * 1024);
      return read(() => {
        callback(input.authorize);
        const h = storedHead(key);
        active(h);
        const current = readMaterialization(key, h);
        if (
          !current ||
          !sameCursor(cache.cursor, current.cursor) ||
          cache.checkpointId !== current.checkpointId ||
          cache.byteLength !== current.byteLength ||
          cache.sha256 !== current.sha256
        )
          return null;
        if (offset > current.byteLength)
          invalid("Invalid range in the Collection's saved records.");
        try {
          return checkpoints.read(key, current.checkpointId, offset, length);
        } catch {
          return null;
        }
      });
    },
    cacheMaterialization(input) {
      const expected = cursor(input.expected),
        checkpoint = structuredClone(input.checkpoint),
        authorize = input.authorize,
        account = input.account;
      if (checkpoint instanceof Uint8Array)
        invalid("Materialization requires a sealed checkpoint stage.");
      synchronous(authorize);
      if (account) synchronous(account);
      return tx(() => {
        callback(authorize);
        const h = storedHead(expected);
        active(h);
        assertCommittedPrefix(expected, h);
        const previous = readMaterialization(expected, h);
        if (previous && previous.cursor.revision > expected.revision)
          throw new JournalError(
            "conflict",
            "A newer copy of this Collection's records is already saved.",
          );
        const resolved = checkpoints.resolve(expected, checkpoint, true);
        if (resolved.expectedBytes > h.capacityBytes)
          invalid("This Collection's records are larger than the space reserved for them.");
        const releasedBytes = materializationRelease(expected);
        const bytes = resolved.storageBytes + Buffer.byteLength(JSON.stringify(expected)) + 512;
        if ((resolved.stagedCreditBytes || releasedBytes) && !account)
          invalid("Materialization replacement requires quota accounting.");
        if (account)
          callback(() =>
            account(
              Object.freeze({
                bytes,
                stagedCreditBytes: resolved.stagedCreditBytes,
                releasedBytes,
              }),
            ),
          );
        callback(authorize);
        const current = storedHead(expected);
        active(current);
        assertCommittedPrefix(expected, current);
        const newer = readMaterialization(expected, current);
        if (newer && newer.cursor.revision > expected.revision)
          throw new JournalError(
            "conflict",
            "A newer copy of this Collection's records is already saved.",
          );
        removeMaterialization(expected);
        const checkpointId = checkpoints.activate(expected, checkpoint);
        db.prepare("INSERT INTO dohc_dataset_materializations VALUES(?,?,?,?,?,?,?)").run(
          expected.workspaceId,
          expected.datasetId,
          JSON.stringify(expected),
          checkpointId,
          resolved.expectedBytes,
          resolved.sha256,
          account ? bytes : 0,
        );
        return {
          cursor: expected,
          checkpointId,
          byteLength: resolved.expectedBytes,
          sha256: resolved.sha256,
        };
      });
    },
    assertNotDeleted(value, authorize) {
      const key = scope(value);
      callback(authorize);
      notDeleted(key);
    },
    destroy(input) {
      const expected = cursor(input.expected),
        authorize = input.authorize,
        cleanup = input.cleanup;
      synchronous(authorize);
      if (cleanup) synchronous(cleanup);
      tx(() => {
        callback(authorize);
        const h = storedHead(expected);
        active(h);
        assertCursor(expected, h.cursor);
        db.prepare("INSERT INTO dohc_dataset_deletions VALUES(?,?,?,?,?,?,?)").run(
          expected.workspaceId,
          expected.datasetId,
          expected.hostEpoch,
          expected.approvedRevisionHash,
          expected.revision,
          expected.digest,
          integer(now()),
        );
        db.prepare(
          "UPDATE dohc_dataset_journals SET active=0 WHERE workspace_id=? AND dataset_id=?",
        ).run(expected.workspaceId, expected.datasetId);
        if (cleanup) callback(cleanup);
        callback(authorize);
        checkpoints.destroy(expected);
        for (const table of [
          "dohc_dataset_checkpoint_times",
          "dohc_dataset_approval_provenance",
          "dohc_dataset_approvers",
          "dohc_dataset_materializations",
          "dohc_dataset_receipts",
          "dohc_dataset_events",
          "dohc_dataset_checkpoint_history",
          "dohc_dataset_journals",
        ])
          db.prepare(`DELETE FROM ${table} WHERE workspace_id=? AND dataset_id=?`).run(
            expected.workspaceId,
            expected.datasetId,
          );
      });
    },
    stageCheckpoint(input) {
      const key = scope(input.scope),
        authorize = input.authorize;
      return checkpoints.stageCheckpoint({
        ...input,
        scope: key,
        authorize: () => {
          callback(authorize);
          notDeleted(key);
        },
      });
    },
    appendCheckpointChunk: checkpoints.appendCheckpointChunk,
    sealCheckpoint: checkpoints.sealCheckpoint,
    sealMaterializationCheckpoint(input) {
      const stage = structuredClone(input.stage),
        key = scope(stage.scope),
        authorize = input.authorize;
      return checkpoints.sealMaterializationCheckpoint({
        stage,
        authorize: () => {
          callback(authorize);
          notDeleted(key);
        },
      });
    },
    discardCheckpoint: checkpoints.discardCheckpoint,
    checkpointStages: checkpoints.checkpointStages,
    reclaimCheckpointStages: checkpoints.reclaimCheckpointStages,
    captureExport(input) {
      const key = scope(input.scope);
      return tx(() => {
        callback(input.authorize);
        const h = storedHead(key),
          checkpoint = exportRecord(key, h.checkpointCursor.revision);
        if (checkpoint.kind !== "checkpoint")
          return corrupt("This Collection's saved records are missing, so dohc cannot export it.");
        synchronous(input.capture);
        const captured = callback(() => input.capture({ ...h.cursor }));
        callback(input.authorize);
        return { cursor: h.cursor, checkpoint, captured };
      });
    },
    exportPage(input) {
      const key = scope(input.scope),
        through = cursor(input.through),
        after = integer(input.afterRevision, -1),
        limit = integer(input.limit ?? 64, 1, 64);
      if (
        through.workspaceId !== key.workspaceId ||
        through.datasetId !== key.datasetId ||
        after > through.revision
      )
        invalid("Invalid export range.");
      return read(() => {
        callback(input.authorize);
        assertCursor(through, exportRecord(key, through.revision).cursor);
        const records: JournalExportRecord[] = [];
        let bytes = 0;
        for (
          let revision = after + 1;
          revision <= through.revision && records.length < limit;
          revision++
        ) {
          const record = exportRecord(key, revision),
            size = Buffer.byteLength(JSON.stringify(record)),
            limit = record.kind === "event" ? JOURNAL_RECORD_BYTES : 1024 * 1024;
          if (size > limit)
            invalid(appBackendLimit("Recovery history record", limit, size, "bytes"));
          if (records.length > 0 && bytes + size > 1024 * 1024) break;
          records.push(record);
          bytes += size;
        }
        return records;
      });
    },
    exportBlob(input) {
      const key = scope(input.scope),
        record = input.record,
        revision = integer(record.cursor.revision),
        offset = integer(input.offset),
        length = integer(input.length ?? 1024 * 1024, 1, 1024 * 1024);
      if (
        record.cursor.workspaceId !== key.workspaceId ||
        record.cursor.datasetId !== key.datasetId ||
        offset > record.byteLength
      )
        invalid("Invalid export blob range.");
      return read(() => {
        callback(input.authorize);
        const current = exportRecord(key, revision);
        if (!sameJournalRecord(current, record))
          return corrupt("The Collection changed during export. Try again.");
        const checkpoint =
          record.kind === "checkpoint"
            ? db
                .prepare(`SELECT checkpoint_id FROM dohc_dataset_journals WHERE workspace_id=? AND dataset_id=? AND checkpoint_revision=?
          UNION ALL SELECT checkpoint_id FROM dohc_dataset_checkpoint_history WHERE workspace_id=? AND dataset_id=? AND revision=?`)
                .get(
                  key.workspaceId,
                  key.datasetId,
                  revision,
                  key.workspaceId,
                  key.datasetId,
                  revision,
                )
            : undefined;
        const row =
          record.kind === "event"
            ? db
                .prepare(
                  "SELECT substr(changeset,?,?) AS bytes FROM dohc_dataset_events WHERE workspace_id=? AND dataset_id=? AND revision=?",
                )
                .get(offset + 1, length, key.workspaceId, key.datasetId, revision)
            : checkpoint
              ? { bytes: checkpoints.read(key, String(checkpoint.checkpoint_id), offset, length) }
              : undefined;
        if (
          !row ||
          !(row.bytes instanceof Uint8Array) ||
          row.bytes.byteLength !== Math.min(length, record.byteLength - offset)
        )
          return corrupt(
            "Part of this Collection's saved data is missing, so dohc cannot export it.",
          );
        return new Uint8Array(row.bytes);
      });
    },
    checkpointBefore(input) {
      const key = scope(input.scope),
        before = integer(input.revision, 1);
      return tx(() => {
        callback(input.authorize);
        storedHead(key);
        const row = db
          .prepare(
            "SELECT MAX(revision) AS revision FROM dohc_dataset_checkpoint_history WHERE workspace_id=? AND dataset_id=? AND revision<?",
          )
          .get(key.workspaceId, key.datasetId, before);
        if (row?.revision === null || row?.revision === undefined)
          throw new JournalError(
            "conflict",
            "This Collection has no saved records for that point in its history.",
          );
        const record = exportRecord(key, Number(row.revision));
        if (record.kind !== "checkpoint")
          return corrupt("An earlier saved copy of this Collection's records is damaged.");
        return record;
      });
    },
    initialize(input) {
      const key = scope(input.scope),
        hostEpoch = text(input.hostEpoch, 256),
        approvedRevisionHash = digest(input.approvedRevisionHash),
        source = text(input.source, 256 * 1024),
        schemaSql = text(input.schemaSql, 256 * 1024),
        definitionJson = resultText(input.definitionJson);
      const checkpoint =
          input.checkpoint instanceof Uint8Array
            ? copyBytes(input.checkpoint, maxCheckpoint, "Collection checkpoint")
            : structuredClone(input.checkpoint),
        capacityBytes = integer(input.capacityBytes ?? 128 * 1024 * 1024, 4096, maxCheckpoint);
      const authorize = input.authorize,
        account = input.account;
      synchronous(authorize);
      if (account) synchronous(account);
      return tx(() => {
        callback(authorize);
        notDeleted(key);
        const resolved = checkpoints.resolve(key, checkpoint),
          checkpointSha256 = resolved.sha256;
        if (resolved.expectedBytes > capacityBytes)
          invalid("This Collection's records are larger than the space reserved for them.");
        const initial = cursor({
          ...key,
          hostEpoch,
          approvedRevisionHash,
          revision: 0,
          digest: checkpointHash(
            { ...key, hostEpoch, approvedRevisionHash, revision: 0 },
            checkpointSha256,
            source,
            schemaSql,
            definitionJson,
            capacityBytes,
            null,
          ),
        });
        const exists = db
          .prepare("SELECT 1 FROM dohc_dataset_journals WHERE workspace_id=? AND dataset_id=?")
          .get(key.workspaceId, key.datasetId);
        if (exists) {
          const h = storedHead(key);
          active(h);
          if (
            !sameIdentity(initial, h.cursor) ||
            h.checkpointCursor.digest !== initial.digest ||
            h.checkpointCursor.revision !== 0 ||
            h.capacityBytes !== capacityBytes
          )
            throw new JournalError(
              "conflict",
              "This Collection's first saved state does not match its approved rules.",
            );
          return h.cursor;
        }
        if (resolved.stagedCreditBytes && !account)
          invalid("Staged checkpoint activation requires quota accounting.");
        if (account)
          callback(() =>
            account(
              Object.freeze({
                bytes:
                  capacityBytes +
                  resolved.storageBytes +
                  Buffer.byteLength(JSON.stringify([initial, source, schemaSql, definitionJson])) +
                  512,
                capacityBytes,
                stagedCreditBytes: resolved.stagedCreditBytes,
              }),
            ),
          );
        callback(authorize);
        notDeleted(key);
        const checkpointId = checkpoints.activate(key, checkpoint);
        db.prepare("INSERT INTO dohc_dataset_journals VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
          key.workspaceId,
          key.datasetId,
          hostEpoch,
          approvedRevisionHash,
          source,
          schemaSql,
          definitionJson,
          0,
          initial.digest,
          1,
          capacityBytes,
          checkpointId,
          checkpointSha256,
          0,
          initial.digest,
          null,
        );
        recordCheckpointTime(initial);
        recordApproval(initial, input.approvalAgent);
        return initial;
      });
    },
    transitionCheckpoint(input) {
      const expected = cursor(input.expected),
        hostEpoch = text(input.hostEpoch, 256),
        approvedRevisionHash = digest(input.approvedRevisionHash);
      const source = text(input.source, 256 * 1024),
        schemaSql = text(input.schemaSql, 256 * 1024),
        definitionJson = resultText(input.definitionJson);
      const checkpoint =
          input.checkpoint instanceof Uint8Array
            ? copyBytes(input.checkpoint, maxCheckpoint, "Collection checkpoint")
            : structuredClone(input.checkpoint),
        authorize = input.authorize,
        account = input.account;
      const requestedCapacity =
        input.capacityBytes === undefined
          ? undefined
          : integer(input.capacityBytes, 4096, maxCheckpoint);
      synchronous(authorize);
      if (account) synchronous(account);
      return tx(() => {
        callback(authorize);
        const resolved = checkpoints.resolve(expected, checkpoint),
          checkpointSha256 = resolved.sha256;
        const h = storedHead(expected);
        active(h);
        const capacityBytes = requestedCapacity ?? h.capacityBytes;
        if (capacityBytes < h.capacityBytes)
          invalid("A Collection change cannot shrink the space reserved for its records.");
        if (resolved.expectedBytes > capacityBytes)
          invalid("This Collection's records are larger than the space reserved for them.");
        const next = cursor({
          ...expected,
          hostEpoch,
          approvedRevisionHash,
          revision: integer(expected.revision + 1, 1),
          digest: checkpointHash(
            { ...expected, hostEpoch, approvedRevisionHash, revision: expected.revision + 1 },
            checkpointSha256,
            source,
            schemaSql,
            definitionJson,
            capacityBytes,
            expected,
          ),
        });
        // Lost transition acknowledgments do not run host accounting twice.
        if (
          h.checkpointPrevious &&
          sameCursor(h.checkpointPrevious, expected) &&
          sameCursor(h.checkpointCursor, next)
        )
          return next;
        assertCursor(expected, h.cursor);
        if (
          approvedRevisionHash === expected.approvedRevisionHash &&
          (source !== h.source || schemaSql !== h.schemaSql || definitionJson !== h.definitionJson)
        )
          invalid("Changed Collection rules need a new approval.");
        const releasedBytes = materializationRelease(expected);
        const bytes =
          resolved.storageBytes +
          Buffer.byteLength(JSON.stringify([next, expected, source, schemaSql, definitionJson])) +
          1024 +
          capacityBytes -
          h.capacityBytes -
          releasedBytes;
        if ((resolved.stagedCreditBytes || releasedBytes) && !account)
          invalid("Staged checkpoint activation requires quota accounting.");
        if (account)
          callback(() =>
            account(
              Object.freeze({
                bytes,
                capacityBytes,
                capacityDeltaBytes: capacityBytes - h.capacityBytes,
                cursor: next,
                stagedCreditBytes: resolved.stagedCreditBytes,
              }),
            ),
          );
        callback(authorize);
        removeMaterialization(expected);
        const checkpointId = checkpoints.activate(expected, checkpoint);
        db.prepare(`INSERT INTO dohc_dataset_checkpoint_history(workspace_id,dataset_id,revision,cursor_json,previous_json,source,schema_sql,
          definition_json,capacity_bytes,checkpoint_id,checkpoint_sha256)
          SELECT workspace_id,dataset_id,checkpoint_revision,?,checkpoint_previous_json,source,schema_sql,definition_json,capacity_bytes,checkpoint_id,checkpoint_sha256
          FROM dohc_dataset_journals WHERE workspace_id=? AND dataset_id=?`).run(
          JSON.stringify(h.checkpointCursor),
          expected.workspaceId,
          expected.datasetId,
        );
        const changed = db
          .prepare(`UPDATE dohc_dataset_journals SET host_epoch=?,approved_revision_hash=?,source=?,schema_sql=?,definition_json=?,
          revision=?,digest=?,capacity_bytes=?,checkpoint_id=?,checkpoint_sha256=?,checkpoint_revision=?,checkpoint_digest=?,checkpoint_previous_json=?
          WHERE workspace_id=? AND dataset_id=? AND host_epoch=? AND approved_revision_hash=? AND revision=? AND digest=? AND active=1`)
          .run(
            hostEpoch,
            approvedRevisionHash,
            source,
            schemaSql,
            definitionJson,
            next.revision,
            next.digest,
            capacityBytes,
            checkpointId,
            checkpointSha256,
            next.revision,
            next.digest,
            JSON.stringify(expected),
            expected.workspaceId,
            expected.datasetId,
            expected.hostEpoch,
            expected.approvedRevisionHash,
            expected.revision,
            expected.digest,
          );
        if (Number(changed.changes) !== 1)
          throw new JournalError(
            "conflict",
            "The Collection changed while dohc saved its records. Try again.",
          );
        recordCheckpointTime(next);
        recordApproval(next, input.approvalAgent);
        return next;
      });
    },
    claimInactiveCheckpoint(input) {
      const expected = cursor(input.expected),
        hostEpoch = text(input.hostEpoch, 256),
        approvedRevisionHash = digest(input.approvedRevisionHash);
      if (hostEpoch === expected.hostEpoch)
        invalid("A restored Collection needs a new host session.");
      const source = text(input.source, 256 * 1024),
        schemaSql = text(input.schemaSql, 256 * 1024),
        definitionJson = resultText(input.definitionJson);
      const checkpoint =
          input.checkpoint instanceof Uint8Array
            ? copyBytes(input.checkpoint, maxCheckpoint, "Collection checkpoint")
            : structuredClone(input.checkpoint),
        authorize = input.authorize,
        account = input.account;
      synchronous(authorize);
      if (account) synchronous(account);
      return tx(() => {
        callback(authorize);
        const h = storedHead(expected);
        if (approvedRevisionHash !== expected.approvedRevisionHash)
          invalid("Restoring a Collection cannot change its approved rules.");
        const resolved = checkpoints.resolve(expected, checkpoint),
          capacityBytes = h.capacityBytes;
        if (source !== h.source || schemaSql !== h.schemaSql || definitionJson !== h.definitionJson)
          invalid("Restoring a Collection cannot change its approved rules.");
        if (input.capacityBytes !== undefined && input.capacityBytes !== capacityBytes)
          invalid("Restoring a Collection cannot change the space reserved for its records.");
        if (resolved.expectedBytes > capacityBytes)
          invalid("This Collection's records are larger than the space reserved for them.");
        const next = cursor({
          ...expected,
          hostEpoch,
          approvedRevisionHash,
          revision: integer(expected.revision + 1, 1),
          digest: checkpointHash(
            { ...expected, hostEpoch, approvedRevisionHash, revision: expected.revision + 1 },
            resolved.sha256,
            source,
            schemaSql,
            definitionJson,
            capacityBytes,
            expected,
          ),
        });
        if (
          h.active &&
          h.checkpointPrevious &&
          sameCursor(h.checkpointPrevious, expected) &&
          sameCursor(h.checkpointCursor, next)
        )
          return next;
        if (h.active)
          throw new JournalError("conflict", "This Collection is already open on this host.");
        assertCursor(expected, h.cursor);
        if (
          db
            .prepare(
              "SELECT 1 FROM dohc_dataset_checkpoint_history WHERE workspace_id=? AND dataset_id=? AND json_extract(cursor_json,'$.hostEpoch')=? LIMIT 1",
            )
            .get(expected.workspaceId, expected.datasetId, hostEpoch) ||
          db
            .prepare(
              "SELECT 1 FROM dohc_dataset_events WHERE workspace_id=? AND dataset_id=? AND host_epoch=? LIMIT 1",
            )
            .get(expected.workspaceId, expected.datasetId, hostEpoch)
        )
          invalid("A restored Collection needs a new host session.");
        const releasedBytes = materializationRelease(expected);
        const bytes =
          resolved.storageBytes +
          Buffer.byteLength(JSON.stringify([next, expected, source, schemaSql, definitionJson])) +
          1024 -
          releasedBytes;
        if ((resolved.stagedCreditBytes || releasedBytes) && !account)
          invalid("Staged checkpoint activation requires quota accounting.");
        if (account)
          callback(() =>
            account(
              Object.freeze({
                bytes,
                capacityBytes,
                capacityDeltaBytes: 0,
                cursor: next,
                stagedCreditBytes: resolved.stagedCreditBytes,
              }),
            ),
          );
        callback(authorize);
        removeMaterialization(expected);
        const checkpointId = checkpoints.activate(expected, checkpoint);
        db.prepare(`INSERT INTO dohc_dataset_checkpoint_history(workspace_id,dataset_id,revision,cursor_json,previous_json,source,schema_sql,
          definition_json,capacity_bytes,checkpoint_id,checkpoint_sha256)
          SELECT workspace_id,dataset_id,checkpoint_revision,?,checkpoint_previous_json,source,schema_sql,definition_json,capacity_bytes,checkpoint_id,checkpoint_sha256
          FROM dohc_dataset_journals WHERE workspace_id=? AND dataset_id=?`).run(
          JSON.stringify(h.checkpointCursor),
          expected.workspaceId,
          expected.datasetId,
        );
        const changed = db
          .prepare(`UPDATE dohc_dataset_journals SET active=1,host_epoch=?,approved_revision_hash=?,source=?,schema_sql=?,definition_json=?,
          revision=?,digest=?,checkpoint_id=?,checkpoint_sha256=?,checkpoint_revision=?,checkpoint_digest=?,checkpoint_previous_json=?
          WHERE workspace_id=? AND dataset_id=? AND host_epoch=? AND approved_revision_hash=? AND revision=? AND digest=? AND active=0`)
          .run(
            hostEpoch,
            approvedRevisionHash,
            source,
            schemaSql,
            definitionJson,
            next.revision,
            next.digest,
            checkpointId,
            resolved.sha256,
            next.revision,
            next.digest,
            JSON.stringify(expected),
            expected.workspaceId,
            expected.datasetId,
            expected.hostEpoch,
            expected.approvedRevisionHash,
            expected.revision,
            expected.digest,
          );
        if (Number(changed.changes) !== 1)
          throw new JournalError(
            "conflict",
            "The Collection changed while dohc restored it. Try again.",
          );
        recordCheckpointTime(next);
        return next;
      });
    },
    head(value, authorize, receipt) {
      const key = scope(value),
        retry =
          receipt &&
          ([
            text(receipt.callerKey, 1024),
            text(receipt.idempotencyKey, 128),
            digest(receipt.payloadSha256),
          ] as const);
      return read(() => {
        callback(authorize);
        const {
          cursor: current,
          active: enabled,
          source,
          schemaSql,
          definitionJson,
          capacityBytes,
          checkpointSha256,
        } = storedHead(key);
        return {
          cursor: current,
          active: enabled,
          source,
          schemaSql,
          definitionJson,
          capacityBytes,
          checkpointSha256,
          ...(retry ? { receipt: enabled ? readReceipt(key, ...retry) : null } : {}),
        };
      });
    },
    receipt(input) {
      const key = scope(input.scope),
        callerKey = text(input.callerKey, 1024),
        idempotencyKey = text(input.idempotencyKey, 128),
        payloadSha256 = digest(input.payloadSha256),
        authorize = input.authorize;
      return read(() => {
        callback(authorize);
        active(storedHead(key));
        return readReceipt(key, callerKey, idempotencyKey, payloadSha256);
      });
    },
    receiptOperation(input) {
      const key = scope(input.scope);
      return read(() => {
        callback(input.authorize);
        active(storedHead(key));
        const event = receiptEvent(
          key,
          text(input.callerKey, 1024),
          text(input.idempotencyKey, 128),
        );
        return event
          ? { operation: event.operation, approvedRevisionHash: event.cursor.approvedRevisionHash }
          : null;
      });
    },
    receiptKeys(input) {
      const key = scope(input.scope),
        callerKey = text(input.callerKey, 1024),
        keys = input.idempotencyKeys.map((value) => text(value, 128)),
        authorize = input.authorize;
      return read(() => {
        callback(authorize);
        active(storedHead(key));
        const find = stmt(
          "SELECT 1 FROM dohc_dataset_receipts WHERE workspace_id=? AND dataset_id=? AND caller_key=? AND idempotency_key=?",
        );
        return new Set(
          keys.filter((value) => find.get(key.workspaceId, key.datasetId, callerKey, value)),
        );
      });
    },
    draftOperation,
    commitOperation(input) {
      const draft = draftOperation(input),
        { event } = draft,
        authorize = input.authorize;
      return tx(() => {
        callback(authorize);
        const receipt = saveDraft(draft, authorize);
        if (receipt) return { kind: "replayed", receipt };
        return {
          kind: "committed",
          receipt: {
            revision: event.cursor.revision,
            payloadSha256: event.payloadSha256,
            resultJson: event.resultJson,
          },
          event,
        };
      });
    },
    commitDrafts(drafts, authorize) {
      let error: unknown;
      for (let count = drafts.length; count > 0;) {
        let failed: number | undefined;
        try {
          tx(() => {
            callback(authorize);
            for (let index = 0; index < count; index++) {
              failed = index;
              if (saveDraft(drafts[index]!)) throw ALREADY_SAVED;
            }
            failed = undefined;
            // Nothing is saved until this transaction commits, so a refusal here saves none of it.
            callback(authorize);
          });
          return error === undefined ? { saved: count } : { saved: count, error };
        } catch (cause) {
          if (failed === undefined) throw cause;
          error = cause === ALREADY_SAVED ? undefined : cause;
          count = failed;
        }
      }
      return error === undefined ? { saved: 0 } : { saved: 0, error };
    },
    cursorAt(input) {
      const key = scope(input.scope),
        revision = integer(input.revision),
        authorize = input.authorize;
      return read(() => {
        callback(authorize);
        const { cursor: head, checkpointCursor } = storedHead(key);
        if (revision === head.revision) return head;
        if (revision === checkpointCursor.revision) return checkpointCursor;
        if (revision < checkpointCursor.revision || revision > head.revision) return null;
        const row = stmt(
          "SELECT digest FROM dohc_dataset_events WHERE workspace_id=? AND dataset_id=? AND revision=?",
        ).get(key.workspaceId, key.datasetId, revision);
        // `events` checks this cursor against the whole event before anything is read after it.
        return row ? { ...head, revision, digest: digest(String(row.digest)) } : null;
      });
    },
    events(input) {
      const key = scope(input.scope),
        after = cursor(input.after),
        limit = integer(input.limit ?? 100, 1, 1000),
        byteLimit = integer(input.byteLimit ?? maxPage, 1, maxPage),
        authorize = input.authorize;
      return read(() => {
        callback(authorize);
        const h = storedHead(key);
        if (after.revision < h.checkpointCursor.revision)
          throw new JournalError("conflict", "The Collection's tables changed. Download it again.");
        if (!sameIdentity(after, h.cursor) || after.revision > h.cursor.revision)
          throw new JournalError("conflict", "The Collection changed. Try again.");
        const previous =
          after.revision === h.checkpointCursor.revision
            ? h.checkpointCursor
            : readEvent(key, after.revision).cursor;
        assertCursor(after, previous);
        const headers = db
          .prepare(
            "SELECT revision,storage_bytes FROM dohc_dataset_events WHERE workspace_id=? AND dataset_id=? AND revision>? ORDER BY revision LIMIT ?",
          )
          .all(key.workspaceId, key.datasetId, after.revision, limit);
        let current = after,
          total = 0;
        const events: JournalEvent[] = [];
        for (const header of headers) {
          const size = Number(header.storage_bytes);
          if (!Number.isSafeInteger(size) || size < 1 || size > maxEvent)
            return corrupt("A saved change in this Collection's history is damaged.");
          if (total + size > byteLimit) {
            if (!events.length) invalid("Event exceeds the requested page byte limit.");
            break;
          }
          const event = readEvent(key, Number(header.revision));
          if (
            event.cursor.revision !== current.revision + 1 ||
            event.previousDigest !== current.digest ||
            !sameIdentity(event.cursor, current)
          )
            return corrupt("This Collection's history has a gap.");
          events.push(event);
          total += size;
          current = event.cursor;
        }
        if (current.revision === h.cursor.revision) {
          if (current.digest !== h.cursor.digest)
            return corrupt("This Collection's latest change does not match its checksum.");
        } else if (headers.length < limit && events.length === headers.length)
          return corrupt("The latest changes are missing from this Collection's history.");
        return { events, head: h.cursor };
      });
    },
    checkpoint(input) {
      const key = scope(input.scope),
        authorize = input.authorize,
        revision = input.revision === undefined ? undefined : integer(input.revision);
      return read(() => {
        callback(authorize);
        const h = storedHead(key);
        const requested = revision ?? h.checkpointCursor.revision;
        if (requested === h.checkpointCursor.revision) {
          const bytes = checkpointBytes(key, h.checkpointId, h.checkpointSha256, authorize);
          return {
            cursor: h.checkpointCursor,
            bytes,
            sha256: h.checkpointSha256,
            source: h.source,
            schemaSql: h.schemaSql,
            definitionJson: h.definitionJson,
          };
        }
        if (requested > h.checkpointCursor.revision)
          throw new JournalError(
            "conflict",
            "This Collection has no saved records for that point in its history.",
          );
        const row = db
          .prepare(
            "SELECT * FROM dohc_dataset_checkpoint_history WHERE workspace_id=? AND dataset_id=? AND revision=?",
          )
          .get(key.workspaceId, key.datasetId, requested);
        if (!row)
          throw new JournalError(
            "conflict",
            "This Collection has no saved records for that point in its history.",
          );
        try {
          const oldCursor = cursor(JSON.parse(String(row.cursor_json))),
            previous =
              row.previous_json === null ? null : cursor(JSON.parse(String(row.previous_json)));
          const source = text(String(row.source), 256 * 1024),
            schemaSql = text(String(row.schema_sql), 256 * 1024),
            definitionJson = resultText(String(row.definition_json)),
            capacityBytes = integer(Number(row.capacity_bytes), 4096),
            sha256 = digest(String(row.checkpoint_sha256)),
            bytes = checkpointBytes(key, String(row.checkpoint_id), sha256, authorize);
          if (
            oldCursor.workspaceId !== key.workspaceId ||
            oldCursor.datasetId !== key.datasetId ||
            oldCursor.revision !== requested ||
            (previous
              ? previous.workspaceId !== key.workspaceId ||
                previous.datasetId !== key.datasetId ||
                previous.revision + 1 !== requested
              : requested !== 0) ||
            hash(bytes) !== sha256 ||
            checkpointHash(
              oldCursor,
              sha256,
              source,
              schemaSql,
              definitionJson,
              capacityBytes,
              previous,
            ) !== oldCursor.digest
          )
            return corrupt("An earlier saved copy of this Collection's records is damaged.");
          return { cursor: oldCursor, bytes, sha256, source, schemaSql, definitionJson };
        } catch {
          return corrupt("An earlier saved copy of this Collection's records is damaged.");
        }
      });
    },
    fence(input) {
      const expected = cursor(input.expected),
        authorize = input.authorize;
      return tx(() => {
        callback(authorize);
        const h = storedHead(expected);
        assertCursor(expected, h.cursor);
        db.prepare(
          "UPDATE dohc_dataset_journals SET active=0 WHERE workspace_id=? AND dataset_id=?",
        ).run(expected.workspaceId, expected.datasetId);
        return h.cursor;
      });
    },
  };
}
