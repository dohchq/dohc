import { digest as hash, updateOnlyProposal } from "./persistent-protocol.js";
import {
  parseApprovalAgent,
  type ApprovalAgent,
} from "@dohc/security-contract/approval-provenance";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  APP_BACKEND_BULK_LIMITS,
  APP_BACKEND_INPUT_BYTES,
  APP_BACKEND_LONG_PAGE_ROWS,
  APP_BACKEND_REQUEST_BYTES,
  APP_BACKEND_RESULT_BYTES,
  AppBackendLimitError,
  DATASET_BATCH_REQUEST_BYTES,
  DATASET_BATCH_ROWS,
  appBackendLimit,
  parseAppBackendCaller,
  parseAppBackendJson,
  type AppBackendCaller,
} from "@dohc/security-contract/app-backend";
import {
  DATASET_UNDO_BYTES,
  datasetRevisionsPreserveAccess,
  describeApprovedDataset,
  parseDatasetRevision,
  type AppDatasetBinding,
  type DatasetDescription,
  type DatasetOperation,
  type DatasetRevision,
} from "@dohc/security-contract/dataset";
import {
  effectiveDatasetOperations,
  parseDatasetBinding,
  hasGeneratedDatasetRevision,
} from "@dohc/security-contract/dataset-authorization";
import { nameAppDatasetCall } from "@dohc/security-contract/dataset-call";
import { contractRefusal } from "@dohc/security-contract/dataset-contract";
import {
  dohcDatasetOperations,
  generateDatasetOperations,
  longPageDatasetOperations,
} from "@dohc/security-contract/dataset-operations";
export type { DatasetDescription } from "@dohc/security-contract/dataset";
import {
  datasetRevisionsCompatibleWithSources,
  hasGeneratedDatasetSchema,
  hasGeneratedDatasetSources,
  historyEditTables,
  removedOwnerField,
} from "./dataset-sources.js";
export {
  datasetRevisionsCompatibleWithSources,
  hasGeneratedDatasetSchema,
  hasGeneratedDatasetSources,
};
import {
  DatasetChangeFactsError,
  decodeChangeset,
  type ChangesetRow,
} from "./dataset-change-facts.js";
import { datasetHistoryUndo, matchesHistoryEdit } from "./dataset-history-undo.js";
import { validateDatasetReadResult } from "./dataset-read-result.js";
import {
  describeDatasetRevision,
  verifyDatasetArtifacts,
} from "@dohc/security-contract/dataset-artifacts";
import { initializeAppDatabase, type AppBackendRuntimeOptions } from "./index.js";
import type { PersistentRuntimeOptions } from "./persistent.js";
import type { DatasetCursor, DatasetJournal, DatasetScope, JournalDb } from "./journal.js";
import {
  JournalError,
  preparedStatement,
  readDatasetApprover,
  readOnly,
  recordDatasetApprover,
} from "./journal.js";
import type {
  DatasetBatchResult,
  DatasetInvocation,
  DatasetInvocationResult,
  DatasetRowOutcome,
  createDatasetSupervisor,
  DatasetMigrationCandidate,
} from "./supervisor.js";
import {
  DEFAULT_LIMITS,
  AppBackendRuntimeError,
  isAppBackendRuntimeError,
  operationLimits,
  type AppOperationRefusal,
  type JsonValue,
} from "./protocol.js";
import type { PersistentSqlParam, PersistentSqlResult } from "./persistent-protocol.js";
import {
  createDatasetTraceBuffer,
  DATASET_TRACE_CAPACITY,
  traceFailure,
  traceSuccess,
  type DatasetTraceEntry,
} from "./dataset-trace.js";
export type { DatasetTraceEntry } from "./dataset-trace.js";
export type { PersistentSqlParam, PersistentSqlResult } from "./persistent-protocol.js";
import { prepareDatasetRecoveryExport, type RecoveryAttachment } from "./recovery-export.js";
import { stageDatasetRecovery, type RecoveryLimits } from "./recovery.js";
import { validateDatasetRecovery } from "./recovery-import.js";
import {
  createRecoveryInstaller,
  initializeRecoveryImports,
  type RecoveryInstallOptions,
} from "./recovery-install.js";
import { equalRecoveryCursor } from "./recovery-record.js";
import type { CheckpointStageAllocation } from "./checkpoint-storage.js";
import { createDatasetReplicaHost } from "./replica-host.js";
import {
  datasetHistoryLineage,
  readDatasetHistory,
  readDatasetHistoryRevision,
} from "./dataset-history.js";
import {
  initializeDatasetAttempts,
  reviewDatasetAttempts,
  reconcileDatasetAttempt,
  cancelDatasetAttempt,
  assertDatasetAttemptsCommitted,
  assertDatasetAttemptNotCancelled,
  hasUncommittedDatasetAttempts,
  pruneUncommittedDatasetAttempts,
} from "./dataset-attempts.js";
import {
  createDatasetAutomationClaims,
  DATASET_AUTOMATION_CHAIN_DEPTH,
  type DatasetActor,
  type DatasetPressed,
  type DatasetPressInput,
} from "./dataset-automation-claims.js";
import {
  DatasetHostError,
  DatasetBindingPendingAttemptError,
  DatasetNotArchivedError,
} from "@dohc/app-backend-runtime/dataset-error";
export { DatasetHostError } from "@dohc/app-backend-runtime/dataset-error";
/** An approval named a change, and the prepared change differs from it. */
export const DATASET_CHANGE_EDITED =
  "This change differs from the one you were asked to apply. Review the change to apply it.";

export type DatasetAccess = { kind: "data" } | { kind: "app"; appId: string };
function parseStoredArtifacts(raw: unknown): { schemaSql?: string; operationSource?: string } {
  if (typeof raw !== "string") return {};
  try {
    const value = JSON.parse(raw) as { schemaSql?: unknown; operationSource?: unknown } | null;
    return {
      ...(typeof value?.schemaSql === "string" ? { schemaSql: value.schemaSql } : {}),
      ...(typeof value?.operationSource === "string"
        ? { operationSource: value.operationSource }
        : {}),
    };
  } catch {
    return {};
  }
}

function rulesChanged(): never {
  throw new DatasetHostError(
    "conflict",
    "The Collection's rules changed. Its owner must approve this access again.",
  );
}
/** Resolve only immutable revisions already approved at this host; callers cannot supply compatibility. */
export function resolveCompatibleDatasetRevision(
  db: JournalDb,
  key: DatasetScope,
  reference: { revision: number; revisionSha256: string },
  current?: DatasetRevision,
): DatasetRevision {
  if (
    current &&
    reference.revision === current.revision &&
    reference.revisionSha256 === current.revisionSha256
  )
    return current;
  const catalogRow = db
    .prepare(
      "SELECT revision_json, artifacts_json FROM dohc_dataset_catalog WHERE workspace_id=? AND dataset_id=?",
    )
    .get(key.workspaceId, key.datasetId);
  const catalogRevision = catalogRow ? storedRevision(String(catalogRow.revision_json)) : undefined;
  const approved = current ?? catalogRevision;
  if (!approved)
    throw new DatasetHostError("not_authorized", "You do not have access to this Collection.");
  if (
    reference.revision === approved.revision &&
    reference.revisionSha256 === approved.revisionSha256
  )
    return approved;
  const saved = db
    .prepare(
      "SELECT revision_json, artifacts_json FROM dohc_dataset_catalog_history WHERE workspace_id=? AND dataset_id=? AND revision>=? ORDER BY revision",
    )
    .all(key.workspaceId, key.datasetId, reference.revision);
  const history = saved.map((row) => ({
    revision: storedRevision(String(row.revision_json)),
    ...parseStoredArtifacts(row.artifacts_json),
  }));
  const previous = history[0];
  const executable = db
    .prepare("SELECT source FROM dohc_dataset_journals WHERE workspace_id=? AND dataset_id=?")
    .get(key.workspaceId, key.datasetId);
  if (
    !previous ||
    previous.revision.revision !== reference.revision ||
    previous.revision.revisionSha256 !== reference.revisionSha256 ||
    history.length !== approved.revision - reference.revision ||
    !executable
  )
    rulesChanged();
  const checkpointSource = (revisionSha256: string) =>
    db
      .prepare(
        "SELECT source FROM dohc_dataset_checkpoint_history WHERE workspace_id=? AND dataset_id=? AND json_extract(cursor_json,'$.approvedRevisionHash')=? LIMIT 1",
      )
      .get(key.workspaceId, key.datasetId, revisionSha256);
  const previousCheckpoint = checkpointSource(previous.revision.revisionSha256);
  if (!previousCheckpoint) rulesChanged();
  const approvedArtifacts =
    catalogRevision?.revisionSha256 === approved.revisionSha256
      ? parseStoredArtifacts(catalogRow?.artifacts_json)
      : {};
  const stepCompatible = (
    target: { revision: DatasetRevision; schemaSql?: string; operationSource?: string },
    targetSource: unknown,
  ) => {
    if (typeof targetSource !== "string" || !targetSource.length) return false;
    const sameSources =
      previous.revision.schemaSha256 === target.revision.schemaSha256 &&
      previous.revision.operationsSha256 === target.revision.operationsSha256;
    if (sameSources) {
      return (
        datasetRevisionsPreserveAccess(previous.revision, target.revision) &&
        previousCheckpoint.source === targetSource
      );
    }
    return datasetRevisionsCompatibleWithSources(previous, target);
  };
  for (const [index, entry] of history.entries()) {
    const checkpoint =
      index === 0 ? previousCheckpoint : checkpointSource(entry.revision.revisionSha256);
    if (
      entry.revision.revision !== reference.revision + index ||
      !checkpoint ||
      (index > 0 && !stepCompatible(entry, checkpoint.source))
    )
      rulesChanged();
  }
  if (!stepCompatible({ revision: approved, ...approvedArtifacts }, executable.source))
    rulesChanged();
  return previous.revision;
}
export interface DatasetAuthority {
  /** Trusted automation ceiling, checked at admission and inside each commit transaction. */
  authorizeOperation?: (datasetId: string, operationId: string) => void;
  /** A ceiling that waits, checked after a write's operation runs and before its commit. */
  beforeCommit?: () => Promise<void>;
  caller: AppBackendCaller;
  /** Stable identity derived from the credential, never from request JSON. */
  principalKey: string;
  /** Required for app access, after checking the current publication credential. */
  appId?: string;
  /** An app's preview has no binding here, so the host says whether the app names fields. */
  fieldNames?: true;
  /** Host permission/publication generation; changes invalidate in-flight work. */
  authorityToken?: string;
  /**
   * A host ceiling on the operations an app caller runs: only those its data
   * grant or workspace defaults hold when `grantedOnly` is set, only
   * read-only ones when `readOnlyOnly` is set, and only those in
   * `operationIds` when it is set. Fold its inputs into `authorityToken`, so
   * a narrower ceiling stops in-flight work.
   */
  operationCeiling?: {
    grantedOnly?: boolean;
    readOnlyOnly?: boolean;
    operationIds?: readonly string[];
  };
  /** Operations a named caller holds by its Collection's workspace defaults, beside its own data grant. */
  defaultOperationIds?: readonly string[];
  /** A workspace Admin, checked by the host on this request: they discover every Collection and run each read-only operation, Owner-only ones included, except bulk ones. Writes still need a grant or default. */
  adminReads?: boolean;
  /**
   * The chain depth an automation caller's writes declare, one more than the
   * change that started its run, or a webhook delivery's depth. Required for
   * those callers, refused for any other.
   */
  chainDepth?: number;
  /** From the host's automation context. Older commits and Undo can have no parent. */
  parentClaimId?: string;
  /**
   * Set only when the owner's agent writes, directly or through an app, with
   * the chain depth its run's writes declare: 0 outside a chain, and the id
   * of an agent the person runs themselves. Attribution that grants nothing:
   * it requires the owner caller, and owner administration refuses it.
   */
  agent?: { depth: number; agentId?: string };
  /**
   * The person the owner's or an automation's commit is made by or for, as
   * the host's trusted context names them: the owner's person on the
   * computer that made it, or the person whose change started the run.
   * Provenance that grants nothing. A named caller is its own person, and a
   * link caller never names one, so both refuse it.
   */
  person?: string;
}
/**
 * Who creates a Collection and approves changes to its rules: its owner, or a workspace Admin. Grants no data
 * access. `token` changes when the approver's role or credential does, so an approval in flight stops.
 */
export interface DatasetGovernor {
  role: "owner" | "admin";
  userId: string;
  token: string;
}
export interface DatasetDataGrant {
  operationIds: string[];
  discover: boolean;
  revision: number;
  revisionSha256: string;
}
type Supervisor = Awaited<ReturnType<typeof createDatasetSupervisor>>;
export interface DatasetHostOptions<Context> {
  db: JournalDb;
  transaction: <T>(run: () => T) => T;
  /** Runs a read that writes nothing, such as a deferred BEGIN. Defaults to `transaction`. */
  readTransaction?: <T>(run: () => T) => T;
  journal: DatasetJournal;
  supervisor: Pick<Supervisor, "invoke" | "migrate"> &
    Partial<
      Pick<
        Supervisor,
        | "invokeMany"
        | "querySql"
        | "retire"
        | "prepareMigration"
        | "approveMigration"
        | "migrationPreviewPage"
        | "discardMigration"
      >
    >;
  /** Synchronous. Validate current workspace membership or current app credential here. */
  /** datasetId is absent only for workspace catalog discovery. */
  resolveAuthority(
    context: Context,
    request: { workspaceId: string; datasetId?: string; access: DatasetAccess },
  ): DatasetAuthority;
  /** Synchronous. Without it only the owner governs, as `resolveAuthority` names them. */
  resolveGovernor?(context: Context, key: DatasetScope): DatasetGovernor;
  runtime?: AppBackendRuntimeOptions;
  persistentRuntime?: PersistentRuntimeOptions;
  /** Compile the captured operations artifact to the runtime's supported JavaScript. */
  compileOperations?(source: string, path: string): string | Promise<string>;
  /** Synchronous. True only for relay-pinned intake datasets whose uncommitted drafts prune on commit. */
  isIntakeScope?(scope: DatasetScope): boolean;
  /** Runs in the journal transaction and includes retained catalog artifact bytes. */
  accountCreation?(
    context: Context,
    allocation: DatasetScope & { bytes: number; capacityBytes: number },
  ): void;
  /**
   * Signed retained-byte delta; runs in the binding or grant transaction.
   * `archiving` marks the note that a Collection is archived, at most 1,280 bytes for each. Only an archived Collection
   * can be deleted, so a host must not refuse it for lack of room.
   */
  accountMetadata?(
    context: Context,
    allocation: DatasetScope & { bytes: number; archiving?: true },
  ): void;
  /** Remove host-private resources and refund their ledger inside the destruction transaction. */
  deleteResources?(context: Context, scope: DatasetScope): void;
  /** Checkpoint retention and signed catalog replacement delta, in the transition transaction. */
  accountMigration?(
    context: Context,
    allocation: DatasetScope & { bytes: number; capacityBytes: number; capacityDeltaBytes: number },
  ): void;
  /** Signed staging reservation; use the same retained-byte counter as accountMigration. */
  accountCheckpointStage?(context: Context, allocation: Readonly<CheckpointStageAllocation>): void;
  /** Resolve uploaded files and quota accounting from trusted host state. */
  operationResources?(
    context: Context,
    request: DatasetScope & {
      authority: DatasetAuthority;
      operation: DatasetOperation;
      input: JsonValue;
    },
  ): Pick<DatasetInvocation, "files" | "accountAndAttach">;
  /**
   * Signed retained bytes of automation claims and History rows, in the ledger's
   * transaction. It takes no context: the executor settles claims outside any request.
   */
  accountAutomations?(allocation: DatasetScope & { bytes: number }): void;
  /**
   * Called after a commit that made automation claims, with whether it made
   * any failed, as a chain stop does. A hint: the executor also drains and
   * reports failures at open.
   */
  wakeAutomations?(scope: DatasetScope, failed: boolean): void;
  recovery?: {
    /**
     * The host's private folder for staging recovery files. Asked for before
     * each one, so a host can refuse with words a person reads until it has
     * prepared the folder. It must exist; staging creates only folders in it.
     */
    directory(): Promise<string>;
    limits: RecoveryLimits;
    captureAttachments?(
      context: Context,
      scope: DatasetScope,
      cursor: DatasetCursor,
    ): RecoveryAttachment[];
    openAttachment?(
      context: Context,
      scope: DatasetScope,
      file: RecoveryAttachment,
    ): AsyncIterable<Uint8Array>;
    install?: Omit<RecoveryInstallOptions<Context>, "db" | "transaction" | "journal">;
  };
}
export interface ActivateDatasetInput {
  approvalAgent?: ApprovalAgent | null;
  workspaceId: string;
  revision: DatasetRevision;
  schemaSql: string;
  operationSource: string;
  capacityBytes?: number;
  signal?: AbortSignal;
}
export interface InvokeDatasetInput extends DatasetScope {
  requestBytes?: number;
  revision: number;
  revisionSha256: string;
  operationId: string;
  input: unknown;
  idempotencyKey: string;
  /** The retry key of this person's original grid edit. The reversal has its own key. */
  undoOf?: string;
  /** The original journal event for an owner reversing an edit in History. */
  historyUndo?: Pick<DatasetCursor, "revision" | "digest">;
  /** Include the read snapshot when the owner's table supplies values to History. */
  includeSnapshot?: true;
  access?: DatasetAccess;
  /** Answer a generated read with up to this many rows in place of its own `limit`. The app never sets it. */
  pageRows?: number;
  /**
   * With the first page of a generated read: "0" to learn the list's state, or `<revision>.<token>` to get only what
   * changed since. When only the changes cannot be told, the answer is the ordinary page. The app never sets it.
   */
  changes?: string;
  /** A read of dohc's own through the app, which takes and gives field IDs whatever the app does. The app never sets it. */
  byFieldId?: true;
  /** A person said yes to this call. Only dohc's own window can, so whoever passes this checked that. */
  approved?: true;
  signal?: AbortSignal;
}
/** The same approved write for many rows, by the Owner only. Each row has its own retry key. */
export interface InvokeManyDatasetInput extends DatasetScope {
  requestBytes?: number;
  revision: number;
  revisionSha256: string;
  operationId: string;
  rows: { input: unknown; idempotencyKey: string }[];
  signal?: AbortSignal;
}
export interface MigrateDatasetInput extends Omit<ActivateDatasetInput, "capacityBytes"> {
  expected: DatasetCursor;
  migrationSql: string;
  /**
   * Undo the latest rules change instead of running SQL: the revision must be
   * the rules it replaced, and the records return to the moment before it.
   * Only the Owner can, and only until a record is saved after the change.
   */
  restore?: true;
  /** Explicit private History review. The host derives the field from its journal. */
  restoreRemovedField?: true;
}
type Permission = {
  authority: DatasetAuthority;
  revision: DatasetRevision;
  operations: DatasetOperation[];
  token: string;
  discover: boolean;
  linkReads?: AppDatasetBinding["linkReads"];
  createFields?: AppDatasetBinding["createFields"];
  fieldNames?: true;
};
function text(value: string, maximum = 256): string {
  if (
    typeof value !== "string" ||
    !value.length ||
    value.includes("\0") ||
    Buffer.byteLength(value) > maximum
  )
    throw new DatasetHostError("invalid", "Invalid Collection id.");
  return value;
}
function synchronous<T>(run: () => T): T {
  if (run.constructor.name === "AsyncFunction")
    throw new Error("Dataset host callbacks must be synchronous.");
  const result = run();
  if (result && (typeof result === "object" || typeof result === "function") && "then" in result)
    throw new Error("Dataset host callbacks must be synchronous.");
  return result;
}
/** The operation as approved now. An app bound to older rules keeps their access, not their contracts. */
const approvedOperation = (approved: DatasetRevision, { operationId }: DatasetOperation) =>
  approved.definition.operations.find((operation) => operation.operationId === operationId)!;
/**
 * Why an action's result cannot be saved or answered, or null. A missing yes comes last, so a person is only
 * asked about a call that would save. The action has run by then, and what it did is rolled back.
 */
export function refusedDatasetResult(
  operation: DatasetOperation,
  result: JsonValue,
  caller: Pick<AppBackendCaller, "kind">,
  approved = false,
): AppOperationRefusal | null {
  return (
    (operation.reversedBy === undefined ? null : missingUndo(operation, result)) ??
    contractRefusal(operation, "output", result, caller.kind) ??
    (operation.needsApproval && !approved
      ? {
          code: "needs_approval",
          message: `"${operation.label}" needs a person's yes each time, so nothing was saved. Call it from dohc on the owner's computer, one call at a time.`,
        }
      : null)
  );
}
/**
 * Why a reversible action's result cannot commit, or null: it must hold
 * `undo`, the input its reverse action takes, within DATASET_UNDO_BYTES, so
 * every change it makes has a way back.
 */
function missingUndo(operation: DatasetOperation, result: JsonValue): AppOperationRefusal | null {
  const undo =
    result !== null &&
    typeof result === "object" &&
    !Array.isArray(result) &&
    Object.hasOwn(result, "undo")
      ? result.undo
      : undefined;
  if (undo !== undefined) {
    try {
      parseAppBackendJson(undo, DATASET_UNDO_BYTES);
      return null;
    } catch {
      /* Refused below. */
    }
  }
  return {
    code: "undo_missing",
    message: `${operation.label} is reversed by ${operation.reversedBy}, so it must return undo: the input ${operation.reversedBy} takes to reverse it, at most 16 KB.`,
  };
}
// The most history one read goes through to find what changed. Past it, the caller reads its list again.
const CHANGES_MAX_EVENTS = 1000;
const CHANGES_MAX_BYTES = 1024 * 1024;
function changedRecordId(row: ChangesetRow): string | number {
  const column = row.primaryKey.indexOf(true);
  const value = (row.operation === "insert" ? row.new : row.old)[column];
  const id = typeof value === "bigint" ? Number(value) : value;
  // SQLite's JSON functions end text at a NUL.
  if (
    row.primaryKey.lastIndexOf(true) === column &&
    ((typeof id === "string" && !id.includes("\0")) ||
      (typeof id === "number" && Number.isSafeInteger(id)))
  )
    return id;
  throw new DatasetChangeFactsError("Cannot identify the changed record.");
}
/** A list page's input and its row limit, or null for anything the read answers otherwise or refuses. */
function listPage(input: JsonValue) {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.hasOwn(input, "groupBy") ||
    // Only the host names rows, so an app that does is refused by its own rules.
    Object.hasOwn(input, "ids")
  )
    return null;
  const { limit = 50 } = input;
  return typeof limit === "number" && Number.isSafeInteger(limit) && limit >= 1 && limit <= 100
    ? { input, limit }
    : null;
}
/** Whether the input for the page after `result` stays within the input limit. */
function canFollow(input: Record<string, JsonValue>, result: JsonValue, profile?: "bulk"): boolean {
  const after = (result as { nextCursor?: JsonValue }).nextCursor ?? null;
  return (
    after === null ||
    Buffer.byteLength(JSON.stringify({ ...input, after })) <=
      operationLimits(DEFAULT_LIMITS, profile).inputBytes
  );
}
/** Whether `error` refused a run for passing any of its limits. */
function overLimit(error: unknown): boolean {
  return (
    error instanceof AppBackendLimitError ||
    (isAppBackendRuntimeError(error) && error.refusal.code === "resource_limit")
  );
}
/** Whether `error` refused a result for its size. */
function tooLong(error: unknown): boolean {
  return (
    isAppBackendRuntimeError(error) &&
    error.refusal.code === "resource_limit" &&
    /^(Query result|Operation result|Collection action JSON) exceeded its limit of /.test(
      error.refusal.message,
    )
  );
}

function remember<K, V>(cache: Map<K, V>, key: K, value: V, limit = 64): V {
  if (cache.size >= limit) cache.delete(cache.keys().next().value!);
  cache.set(key, value);
  return value;
}
const parsedRevisions = new Map<string, DatasetRevision>();
function storedRevision(json: string): DatasetRevision {
  const hit = parsedRevisions.get(json);
  parsedRevisions.delete(json);
  return remember(parsedRevisions, json, hit ?? frozen(parseDatasetRevision(JSON.parse(json))), 16);
}
export function frozen<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) frozen(child);
  }
  return value;
}
function denied(): never {
  throw new DatasetHostError("not_authorized", "You do not have access to this Collection.");
}
function chainDepth(value: number | undefined, caller: AppBackendCaller): number | undefined {
  if (caller.kind !== "automation" && caller.kind !== "webhook") {
    if (value !== undefined) denied();
    return undefined;
  }
  if (
    value === undefined ||
    !Number.isSafeInteger(value) ||
    value < (caller.kind === "webhook" ? 0 : 1) ||
    value > DATASET_AUTOMATION_CHAIN_DEPTH
  )
    denied();
  return value;
}
/** The engine's bound on any declared chain depth. The chain stops well before it. */
const MAX_DECLARED_DEPTH = 64;
function agent(
  value: DatasetAuthority["agent"],
  caller: AppBackendCaller,
): DatasetAuthority["agent"] {
  if (value === undefined) return undefined;
  if (
    caller.kind !== "owner" ||
    !Number.isSafeInteger(value.depth) ||
    value.depth < 0 ||
    value.depth > MAX_DECLARED_DEPTH
  )
    denied();
  return value.agentId === undefined
    ? { depth: value.depth }
    : { depth: value.depth, agentId: text(value.agentId) };
}
function person(value: string | undefined, caller: AppBackendCaller): string | undefined {
  if (value === undefined) return undefined;
  if (caller.kind !== "owner" && caller.kind !== "automation") denied();
  return text(value);
}
/** Who made a commit, and the person they made it for, from the authority the host derived. */
function actor(authority: DatasetAuthority): DatasetActor {
  const person = authority.person === undefined ? {} : { userId: authority.person };
  if (authority.caller.kind === "automation")
    return {
      kind: "automation",
      automationId: authority.caller.automationId,
      depth: authority.chainDepth!,
      ...(authority.parentClaimId ? { parentClaimId: authority.parentClaimId } : {}),
      ...person,
    };
  if (authority.caller.kind === "webhook")
    return { kind: "webhook", webhookId: authority.caller.webhookId, depth: authority.chainDepth! };
  const app = authority.appId === undefined ? {} : { appId: authority.appId },
    caller = authority.caller;
  if (authority.agent) {
    const agentId =
      authority.agent.agentId === undefined ? {} : { agentId: authority.agent.agentId };
    return { kind: "agent", depth: authority.agent.depth, ...agentId, ...app, ...person };
  }
  if (caller.kind === "named") return { kind: "named", userId: caller.userId, ...app };
  return caller.kind === "owner" ? { kind: "owner", ...app, ...person } : { kind: "link", ...app };
}
function scope(input: DatasetScope): DatasetScope {
  return { workspaceId: text(input.workspaceId), datasetId: text(input.datasetId) };
}
// A catalog row `c` that no unclaimed import holds.
const CLAIMED =
  "NOT EXISTS(SELECT 1 FROM dohc_dataset_imports i WHERE i.workspace_id=c.workspace_id AND i.dataset_id=c.dataset_id AND i.phase<>'claimed')";
function access(input: DatasetAccess = { kind: "data" }): DatasetAccess {
  if (input.kind === "data" && Object.keys(input).length === 1) return { kind: "data" };
  if (input.kind === "app" && Object.keys(input).length === 2)
    return { kind: "app", appId: text(input.appId) };
  throw new DatasetHostError("invalid", "Invalid Collection access path.");
}

/** Captures approved source once. Every consumer uses that source and current host authority. */
export function createDatasetHost<Context>(options: DatasetHostOptions<Context>) {
  for (const callback of [
    options.transaction,
    options.resolveAuthority,
    options.accountCreation,
    options.accountMetadata,
    options.accountMigration,
    options.accountCheckpointStage,
    options.operationResources,
    options.deleteResources,
    options.accountAutomations,
  ]) {
    if (callback?.constructor.name === "AsyncFunction")
      throw new Error("Dataset host callbacks must be synchronous.");
  }
  const { db, journal } = options;
  function chargeMetadata(
    context: Context,
    allocation: DatasetScope & { bytes: number; archiving?: true },
  ) {
    if (options.accountMetadata) synchronous(() => options.accountMetadata!(context, allocation));
  }
  // Only artifact-verified revisions read from this host's catalog reach this cache.
  const generatedVerdicts = new Map<string, boolean>();
  function generatedRevision(approved: DatasetRevision): boolean {
    const cached = generatedVerdicts.get(approved.revisionSha256);
    if (cached !== undefined) return cached;
    return remember(
      generatedVerdicts,
      approved.revisionSha256,
      hasGeneratedDatasetRevision(approved),
    );
  }
  /** Whether dohc generated the tables of the Collection's approved revision, so text sorts by its bytes. */
  function generatedSchema(key: DatasetScope, approved: DatasetRevision): boolean {
    const { schemaSql } = approvedSource(key, approved);
    return (
      hash(schemaSql) === approved.schemaSha256 &&
      hasGeneratedDatasetSchema(schemaSql, approved.definition)
    );
  }
  function retainedChanges(key: DatasetScope, after: DatasetCursor, authorize: () => void) {
    const page = journal.events({
      scope: key,
      after,
      limit: CHANGES_MAX_EVENTS,
      byteLimit: CHANGES_MAX_BYTES,
      authorize,
    });
    return (page.events.at(-1)?.cursor ?? after).revision === page.head.revision ? page : null;
  }
  /**
   * Add each record of `table` changed after `after` to `changed`, with whether it existed at the first change seen.
   * Returns the last change read, or null when there is too much to read or it cannot be read exactly.
   */
  function collectChanged(
    key: DatasetScope,
    after: DatasetCursor,
    table: string,
    changed: Map<string | number, boolean>,
    authorize: () => void,
  ): DatasetCursor | null {
    try {
      const page = retainedChanges(key, after, authorize);
      if (!page) return null;
      for (const { changeset } of page.events)
        for (const row of decodeChangeset(changeset)) {
          if (row.table !== table) continue;
          const known = changedRecordId(row);
          if (!changed.has(known)) changed.set(known, row.operation !== "insert");
          if (changed.size > APP_BACKEND_LONG_PAGE_ROWS) return null;
        }
      return page.head;
    } catch (error) {
      if (error instanceof JournalError || error instanceof DatasetChangeFactsError) return null;
      throw error;
    }
  }
  /** Verify the whole page in one pass. A delete followed by a create can reuse even the same version. */
  function currentEdits(
    key: DatasetScope,
    approved: DatasetRevision,
    wanted: Set<number>,
    authorize: () => void,
    snapshotDigest?: string,
  ) {
    try {
      if (!wanted.size) return;
      let first = Math.min(...wanted);
      if (wanted.size > 1) {
        // An older large change must not disable a more recent edit that fits on its own.
        const headers = preparedStatement(
          db,
          "SELECT revision,storage_bytes FROM dohc_dataset_events WHERE workspace_id=? AND dataset_id=? AND revision>=? ORDER BY revision DESC LIMIT ?",
        ).all(key.workspaceId, key.datasetId, first, CHANGES_MAX_EVENTS);
        let bytes = 0;
        for (const header of headers) {
          bytes += Number(header.storage_bytes);
          if (bytes > CHANGES_MAX_BYTES) {
            first = Number(header.revision) + 1;
            break;
          }
        }
      }
      const after = journal.cursorAt({ scope: key, revision: first - 1, authorize });
      if (!after || after.approvedRevisionHash !== approved.revisionSha256) return;
      const page = retainedChanges(key, after, authorize);
      if (!page || (snapshotDigest !== undefined && page.head.digest !== snapshotDigest)) return;
      const { schemaSql } = approvedSource(key, approved);
      if (hash(schemaSql) !== approved.schemaSha256) return;
      const generated = hasGeneratedDatasetSchema(schemaSql, approved.definition);
      const tables = historyEditTables(schemaSql, approved.definition, generated);
      if (!tables) return;
      const current = new Map<
        number,
        NonNullable<ReturnType<typeof datasetHistoryUndo>> & { eventDigest: string }
      >();
      // null blocks the entire record. A set blocks only the columns a later
      // update changed while keeping the same version (for example, a move).
      const touched = new Map<string, Set<number> | null>();
      for (const event of page.events.reverse()) {
        const { revision, digest, approvedRevisionHash } = event.cursor;
        const operation = approved.definition.operations.find((op) => op.name === event.operation);
        if (!operation || operation.readOnly || approvedRevisionHash !== approved.revisionSha256)
          break;
        const generatedOperation =
          operation.kind !== "action" && runsDohcCode(key, approved, operation);
        const generatedWrite = generated && generatedOperation;
        // Verifying a saved edit for the grid can require more than a History preview.
        const undo = wanted.has(revision)
          ? datasetHistoryUndo(
              approved,
              event.operation,
              approvedRevisionHash,
              event.resultJson,
              APP_BACKEND_RESULT_BYTES,
            )
          : undefined;
        // A delete and reinsert within the edit itself can look like a single
        // update. Require continuity for the target as well as later events.
        if (
          !generatedWrite &&
          (!event.changeset.byteLength || !updateOnlyProposal(event.proposalId))
        )
          break;
        let matched = false;
        for (const row of decodeChangeset(event.changeset)) {
          const table = tables.get(row.table);
          const id = changedRecordId(row);
          if (
            !table ||
            table.width !== row.primaryKey.length ||
            !row.primaryKey[table.key] ||
            table.numericKey !== (typeof id === "number")
          )
            return current;
          const record = JSON.stringify([row.table, id]);
          const later = touched.get(record);
          if (
            undo &&
            operation.tableId === table.tableId &&
            id === undo.recordId &&
            matchesHistoryEdit(undo, row, table, generatedOperation, later)
          )
            matched = true;

          // Include indirect changes and version-only writes, neither of which
          // necessarily produces an editable field in the operation receipt.
          if (!generatedWrite && row.operation !== "update") return current;
          if (
            row.operation !== "update" ||
            table.version === null ||
            row.new[table.version] !== undefined
          ) {
            touched.set(record, null);
          } else if (later !== null) {
            const columns = later ?? new Set<number>();
            row.new.forEach((value, index) => {
              if (value !== undefined) columns.add(index);
            });
            touched.set(record, columns);
          }
        }
        if (matched && undo) current.set(revision, { ...undo, eventDigest: digest });
      }
      return current;
    } catch (error) {
      if (error instanceof JournalError || error instanceof DatasetChangeFactsError) return;
      throw error;
    }
  }
  const grantedOperations = new WeakMap<DatasetRevision, Map<string, DatasetOperation[]>>();
  function boundOperations(
    bindingJson: string,
    binding: unknown,
    bound: DatasetRevision,
    caller: AppBackendCaller,
  ): DatasetOperation[] {
    let byBinding = grantedOperations.get(bound);
    if (!byBinding) grantedOperations.set(bound, (byBinding = new Map()));
    const key = JSON.stringify([
      bindingJson,
      caller.kind,
      caller.kind === "named" && caller.helper,
    ]);
    return (
      byBinding.get(key) ??
      remember(
        byBinding,
        key,
        frozen(effectiveDatasetOperations(binding, bound, caller, generatedRevision)),
      )
    );
  }
  const migrationCandidates = new Map<
    string,
    {
      candidate: DatasetMigrationCandidate;
      authorityKey: string;
      approved: DatasetRevision;
      previous: DatasetRevision;
      schemaSql: string;
      source: string;
      restore?: true;
    }
  >();
  /** Verify the saved sources against the actual predecessor of the latest rules change. */
  function restorePoint(
    key: DatasetScope,
    approved: DatasetRevision,
    raw: MigrateDatasetInput,
    authorize: () => void,
  ) {
    const { cursor, checkpoint } = options.journal.captureExport({
      scope: key,
      authorize,
      capture: () => null,
    });
    const before = checkpoint.previous;
    if (!before || before.approvedRevisionHash === checkpoint.cursor.approvedRevisionHash)
      throw new DatasetHostError("conflict", "This Collection has no change of its rules to undo.");
    if (!raw.restoreRemovedField && cursor.revision !== checkpoint.cursor.revision)
      throw new DatasetHostError(
        "conflict",
        "Records were saved after this change, so undoing it would lose them. A change can be undone only until the first record is saved after it.",
      );
    const saved = readDatasetHistoryRevision(db, key, before.approvedRevisionHash);
    if (
      raw.schemaSql !== saved.schemaSql ||
      raw.operationSource !== saved.operationSource ||
      describeDatasetRevision({
        definition: saved.revision.definition,
        revision: approved.revision,
        schemaSql: saved.schemaSql,
        operationSource: saved.operationSource,
      }).revisionSha256 !== approved.revisionSha256
    )
      throw new DatasetHostError(
        "conflict",
        "Undoing a change restores the rules it replaced. Refresh History and try again.",
      );
    if (raw.restoreRemovedField) {
      const current = readDatasetHistoryRevision(db, key, checkpoint.cursor.approvedRevisionHash);
      const field = removedOwnerField(saved, current);
      if (
        raw.restore ||
        !field ||
        checkpoint.cursor.revision !== before.revision + 1 ||
        cursor.hostEpoch !== before.hostEpoch ||
        checkpoint.cursor.hostEpoch !== cursor.hostEpoch ||
        checkpoint.cursor.approvedRevisionHash !== raw.expected.approvedRevisionHash ||
        cursor.revision <= checkpoint.cursor.revision
      )
        throw new DatasetHostError(
          "conflict",
          "History can only restore one optional, owner-only field from the latest list change. You can add a blank field in Fields and names.",
        );
      return { fieldRecovery: { ...field, before } };
    }
    return { restoreThrough: before };
  }
  const transaction = <T>(run: () => T): T =>
      synchronous(() => options.transaction(() => synchronous(run))),
    hostRead = options.readTransaction ?? options.transaction,
    readTransaction = readOnly(db, <T>(run: () => T): T =>
      synchronous(() => hostRead(() => synchronous(run))),
    );
  transaction(() => initializeDatasetAttempts(db));
  transaction(() => initializeRecoveryImports(db));
  // The journal's own database, so each commit's claims are part of it.
  const automations = createDatasetAutomationClaims({
    db,
    transaction,
    wake: options.wakeAutomations,
    account(key, bytes) {
      if (options.accountAutomations)
        synchronous(() => options.accountAutomations!({ ...key, bytes }));
    },
  });
  transaction(() =>
    db.exec(`
    CREATE INDEX IF NOT EXISTS dohc_dataset_checkpoint_approval ON dohc_dataset_checkpoint_history(workspace_id,dataset_id,json_extract(cursor_json,'$.approvedRevisionHash'));
    CREATE TABLE IF NOT EXISTS dohc_dataset_catalog (
      workspace_id TEXT NOT NULL, dataset_id TEXT NOT NULL, revision_json TEXT NOT NULL,
      artifacts_json TEXT NOT NULL,
      PRIMARY KEY(workspace_id,dataset_id)) STRICT;
    CREATE TABLE IF NOT EXISTS dohc_dataset_catalog_history (
      workspace_id TEXT NOT NULL, dataset_id TEXT NOT NULL, revision INTEGER NOT NULL,
      revision_json TEXT NOT NULL, artifacts_json TEXT NOT NULL,
      PRIMARY KEY(workspace_id,dataset_id,revision)) STRICT;
    CREATE TABLE IF NOT EXISTS dohc_dataset_bindings (
      workspace_id TEXT NOT NULL, dataset_id TEXT NOT NULL, app_id TEXT NOT NULL,
      binding_json TEXT NOT NULL, token TEXT NOT NULL,
      PRIMARY KEY(workspace_id,dataset_id,app_id)) STRICT;
    CREATE TABLE IF NOT EXISTS dohc_dataset_data_grants (
      workspace_id TEXT NOT NULL, dataset_id TEXT NOT NULL, principal_key TEXT NOT NULL,
      grant_json TEXT NOT NULL, token TEXT NOT NULL,
      PRIMARY KEY(workspace_id,dataset_id,principal_key)) STRICT;
    CREATE TABLE IF NOT EXISTS dohc_dataset_lifecycle (
      workspace_id TEXT NOT NULL, dataset_id TEXT NOT NULL, archived INTEGER NOT NULL CHECK(archived IN(0,1)),
      generation INTEGER NOT NULL, reason TEXT NOT NULL, archived_at_ms INTEGER,
      PRIMARY KEY(workspace_id,dataset_id)) STRICT;
    CREATE TABLE IF NOT EXISTS dohc_dataset_review_generations (
      workspace_id TEXT NOT NULL,dataset_id TEXT NOT NULL,generation INTEGER NOT NULL,
      PRIMARY KEY(workspace_id,dataset_id)) STRICT;
  `),
  );
  transaction(() => {
    for (const table of [
      "dohc_dataset_bindings",
      "dohc_dataset_data_grants",
      "dohc_dataset_lifecycle",
    ]) {
      for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
        const row = operation === "DELETE" ? "OLD" : "NEW";
        db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_review_${operation} AFTER ${operation} ON ${table} BEGIN
          INSERT INTO dohc_dataset_review_generations VALUES(${row}.workspace_id,${row}.dataset_id,1)
          ON CONFLICT(workspace_id,dataset_id) DO UPDATE SET generation=generation+1; END;`);
      }
    }
  });
  function reviewToken(key: DatasetScope, cursor: DatasetCursor) {
    const generation =
      db
        .prepare(
          "SELECT generation FROM dohc_dataset_review_generations WHERE workspace_id=? AND dataset_id=?",
        )
        .get(key.workspaceId, key.datasetId)?.generation ?? 0;
    return hash(
      JSON.stringify([
        cursor.workspaceId,
        cursor.datasetId,
        cursor.hostEpoch,
        cursor.approvedRevisionHash,
        cursor.revision,
        cursor.digest,
        generation,
      ]),
    );
  }
  function authority(
    context: Context,
    key: { workspaceId: string; datasetId?: string },
    through: DatasetAccess,
  ): DatasetAuthority {
    const result = synchronous(() =>
      options.resolveAuthority(context, { ...key, access: through }),
    );
    const caller = parseAppBackendCaller(result.caller);
    const verified = {
      caller,
      principalKey: text(result.principalKey),
      appId: result.appId === undefined ? undefined : text(result.appId),
      fieldNames: result.fieldNames,
      authorityToken:
        result.authorityToken === undefined ? undefined : text(result.authorityToken, 1024),
      chainDepth: chainDepth(result.chainDepth, caller),
      parentClaimId: caller.kind === "automation" ? result.parentClaimId : undefined,
      agent: agent(result.agent, caller),
      person: person(result.person, caller),
      authorizeOperation: result.authorizeOperation,
      beforeCommit: result.beforeCommit,
      operationCeiling: result.operationCeiling,
      defaultOperationIds: caller.kind === "named" ? result.defaultOperationIds : undefined,
      adminReads: caller.kind === "named" && result.adminReads === true,
    };
    if (through.kind === "app" && verified.appId !== through.appId) denied();
    // An automation acts for its Collection, never as an app.
    if (caller.kind === "automation" && through.kind !== "data") denied();
    // A webhook runs exactly the one action it was made for.
    if (
      caller.kind === "webhook" &&
      (through.kind !== "data" ||
        verified.appId !== undefined ||
        verified.operationCeiling?.operationIds?.length !== 1)
    )
      denied();
    return verified;
  }
  function owner(
    context: Context,
    key: { workspaceId: string; datasetId?: string },
  ): DatasetAuthority {
    const result = authority(context, key, { kind: "data" });
    if (result.caller.kind !== "owner" || result.agent) denied();
    return result;
  }
  function recoveryInstaller() {
    const install = options.recovery?.install;
    if (!install) throw new DatasetHostError("invalid", "This host cannot restore Collections.");
    return createRecoveryInstaller({ ...install, db, transaction, journal });
  }
  function captureOwner(
    context: Context,
    key: { workspaceId: string; datasetId?: string },
    signal?: AbortSignal,
  ) {
    const principal = owner(context, key);
    const token = JSON.stringify(principal);
    const authorize = () => {
      signal?.throwIfAborted();
      if (JSON.stringify(owner(context, key)) !== token) denied();
    };
    return { principal, authorize };
  }
  function governor(context: Context, key: DatasetScope): DatasetGovernor {
    if (!options.resolveGovernor) {
      const result = owner(context, key);
      if (result.caller.kind !== "owner") denied();
      return { role: "owner", userId: result.caller.userId, token: JSON.stringify(result) };
    }
    const result = synchronous(() => options.resolveGovernor!(context, key));
    if (result.role !== "owner" && result.role !== "admin") denied();
    return { role: result.role, userId: text(result.userId), token: text(result.token, 4096) };
  }
  const governance = (context: Context, key: DatasetScope) =>
    hash(JSON.stringify([governor(context, key), lifecycle(key).generation]));
  function recordApprover(key: DatasetScope, revisionSha256: string, by: DatasetGovernor) {
    recordDatasetApprover(db, key, revisionSha256, {
      userId: by.userId,
      role: by.role,
      approvedAtMs: Date.now(),
    });
  }
  const stmt = (sql: string) => preparedStatement(db, sql);
  function revision(key: DatasetScope): DatasetRevision {
    const row = stmt(
      "SELECT revision_json FROM dohc_dataset_catalog WHERE workspace_id=? AND dataset_id=?",
    ).get(key.workspaceId, key.datasetId);
    if (!row) denied();
    return storedRevision(String(row.revision_json));
  }
  // Recovery installs a dataset's catalog row before it claims the dataset,
  // which then accepts no work. Lists and descriptions leave it out until then.
  function unclaimed(key: DatasetScope): boolean {
    return (
      stmt(
        "SELECT 1 FROM dohc_dataset_imports WHERE workspace_id=? AND dataset_id=? AND phase<>'claimed'",
      ).get(key.workspaceId, key.datasetId) !== undefined
    );
  }
  function lifecycle(key: DatasetScope): { archived: boolean; generation: number; reason: string } {
    const row = stmt(
      "SELECT archived,generation,reason FROM dohc_dataset_lifecycle WHERE workspace_id=? AND dataset_id=?",
    ).get(key.workspaceId, key.datasetId);
    return row
      ? {
          archived: Number(row.archived) === 1,
          generation: Number(row.generation),
          reason: String(row.reason),
        }
      : { archived: false, generation: 0, reason: "" };
  }
  function live(key: DatasetScope) {
    if (lifecycle(key).archived)
      throw new DatasetHostError(
        "conflict",
        "This Collection is archived. Its owner can restore it.",
      );
  }
  function artifacts(key: DatasetScope): { schemaSql: string; operationSource: string } {
    const row = stmt(
      "SELECT artifacts_json FROM dohc_dataset_catalog WHERE workspace_id=? AND dataset_id=?",
    ).get(key.workspaceId, key.datasetId);
    if (!row) denied();
    const value = JSON.parse(String(row.artifacts_json));
    if (!value || typeof value.schemaSql !== "string" || typeof value.operationSource !== "string")
      throw new Error("This Collection's saved rules are damaged.");
    return value;
  }
  // Rules are remembered only once they match their revision's hashes, so a hit is exactly what
  // that revision approved. Running rules and link reads still check the stored copy every time.
  const approvedSources = new Map<string, ReturnType<typeof artifacts>>();
  function approvedSource(key: DatasetScope, approved: DatasetRevision) {
    const cacheKey = JSON.stringify([key.workspaceId, key.datasetId, approved.revisionSha256]),
      hit = approvedSources.get(cacheKey);
    approvedSources.delete(cacheKey);
    if (hit) return remember(approvedSources, cacheKey, hit);
    const { schemaSql, operationSource } = artifacts(key);
    return hash(schemaSql) === approved.schemaSha256 &&
      hash(operationSource) === approved.operationsSha256
      ? remember(approvedSources, cacheKey, frozen({ schemaSql, operationSource }))
      : { schemaSql, operationSource };
  }
  const dohcOperations = new Map<string, ReadonlySet<string>>();
  /** Whether dohc's code runs for this operation, so its input and its answer have the shape dohc gives them. */
  function runsDohcCode(
    key: DatasetScope,
    approved: DatasetRevision,
    { name }: DatasetOperation,
  ): boolean {
    let names = dohcOperations.get(approved.revisionSha256);
    if (!names) {
      const source = approvedSource(key, approved);
      if (
        hash(source.schemaSql) !== approved.schemaSha256 ||
        hash(source.operationSource) !== approved.operationsSha256
      )
        return false;
      names = remember(
        dohcOperations,
        approved.revisionSha256,
        dohcDatasetOperations({ definition: approved.definition, ...source }),
      );
    }
    return names.has(name);
  }
  async function compile(source: string, path: string): Promise<string> {
    if (path.endsWith(".ts") && !options.compileOperations)
      throw new Error("This host cannot build TypeScript Collection actions.");
    const result = options.compileOperations
      ? await options.compileOperations(source, path)
      : source;
    if (
      typeof result !== "string" ||
      !result.length ||
      Buffer.byteLength(result) > 256 * 1024 ||
      result.includes("\0")
    )
      throw new Error("The built Collection actions are larger than this host allows.");
    return result;
  }
  function currentGrant(
    key: DatasetScope,
    value: unknown,
    approved: DatasetRevision,
  ): DatasetDataGrant {
    const grant = value as DatasetDataGrant;
    resolveCompatibleDatasetRevision(db, key, grant, approved);
    return grant;
  }
  /**
   * The definition this operation may use, narrowed when the caller is pinned to a revision with
   * fewer fields. A narrowed one comes with its own source. Otherwise the approved source runs.
   */
  function pinnedOperationRules(
    key: DatasetScope,
    permitted: Permission,
    pinned: DatasetRevision,
    operation: DatasetOperation,
  ): { definition: DatasetRevision["definition"]; source?: string } {
    const { operationId } = operation,
      approvedOperation = permitted.revision.definition.operations.find(
        (candidate) => candidate.operationId === operationId,
      ),
      pinnedOperation = pinned.definition.operations.find(
        (candidate) => candidate.operationId === operationId,
      );
    const fieldIds = pinnedOperation
      ? operation.fieldIds.filter((fieldId) => pinnedOperation.fieldIds.includes(fieldId))
      : operation.fieldIds;
    if (!approvedOperation?.fieldIds.some((fieldId) => !fieldIds.includes(fieldId)))
      return { definition: permitted.revision.definition };
    if (
      !hasGeneratedDatasetRevision(permitted.revision, generatedRevision) ||
      hash(artifacts(key).operationSource) !== permitted.revision.operationsSha256
    )
      denied();
    const definition = {
      ...permitted.revision.definition,
      operations: permitted.revision.definition.operations.map((candidate) =>
        candidate.operationId === operationId ? { ...candidate, fieldIds } : candidate,
      ),
    };
    return { definition, source: generateDatasetOperations(definition) };
  }
  function permissions(
    context: Context,
    key: DatasetScope,
    through: DatasetAccess,
    includeArchived = false,
  ): Permission {
    const verified = authority(context, key, through),
      approved = revision(key);
    const state = lifecycle(key);
    if (
      state.archived &&
      !(includeArchived && verified.caller.kind === "owner" && through.kind === "data")
    )
      throw new DatasetHostError(
        "conflict",
        "This Collection is archived. Its owner can restore it.",
      );
    // The owner and an automation start from every approved operation. An
    // automation's run checks its reach (ADR 0012) before it invokes one.
    let operations = approved.definition.operations,
      token = "owner",
      discover = true,
      fieldNames = verified.fieldNames,
      createFields: AppDatasetBinding["createFields"],
      linkReads: AppDatasetBinding["linkReads"];
    if (through.kind === "app") {
      const row = stmt(
        "SELECT binding_json,token FROM dohc_dataset_bindings WHERE workspace_id=? AND dataset_id=? AND app_id=?",
      ).get(key.workspaceId, key.datasetId, through.appId);
      if (!row) denied();
      const binding = JSON.parse(String(row.binding_json)) as AppDatasetBinding;
      const boundRevision = resolveCompatibleDatasetRevision(db, key, binding, approved);
      let dataToken = "",
        allowedHelperIds = new Set(verified.defaultOperationIds);
      if (verified.caller.kind === "named") {
        const grant = stmt(
          "SELECT grant_json,token FROM dohc_dataset_data_grants WHERE workspace_id=? AND dataset_id=? AND principal_key=?",
        ).get(key.workspaceId, key.datasetId, verified.principalKey);
        if (grant) {
          const parsed = JSON.parse(String(grant.grant_json)) as DatasetDataGrant;
          try {
            currentGrant(key, parsed, approved);
            for (const operationId of parsed.operationIds) allowedHelperIds.add(operationId);
          } catch (error) {
            if (!(error instanceof DatasetHostError) || error.code !== "conflict") throw error;
          }
          dataToken = String(grant.token);
        }
        verified.caller = { ...verified.caller, helper: allowedHelperIds.size > 0 };
      }
      operations = boundOperations(
        String(row.binding_json),
        binding,
        boundRevision,
        verified.caller,
      ).filter(
        (operation) =>
          verified.caller.kind === "owner" ||
          (operation.access === "link" && !verified.operationCeiling?.grantedOnly) ||
          allowedHelperIds.has(operation.operationId),
      );
      token = JSON.stringify([row.token, dataToken]);
      discover = false;
      createFields = binding.createFields;
      linkReads = binding.linkReads;
      fieldNames = binding.fieldNames;
    } else if (verified.caller.kind === "webhook") {
      operations = operations.filter((operation) => operation.access === "webhook");
      token = "webhook";
      discover = false;
    } else if (verified.caller.kind !== "owner" && verified.caller.kind !== "automation") {
      const row = stmt(
        "SELECT grant_json,token FROM dohc_dataset_data_grants WHERE workspace_id=? AND dataset_id=? AND principal_key=?",
      ).get(key.workspaceId, key.datasetId, verified.principalKey);
      const defaults = verified.defaultOperationIds ?? [],
        admin = verified.adminReads === true;
      if (!row && !defaults.length && !admin) denied();
      let grant: DatasetDataGrant | undefined;
      try {
        grant = row ? currentGrant(key, JSON.parse(String(row.grant_json)), approved) : undefined;
      } catch (error) {
        if (
          (!defaults.length && !admin) ||
          !(error instanceof DatasetHostError) ||
          error.code !== "conflict"
        )
          throw error;
      }
      // A data grant supplies organizer authority without requiring source Edit.
      if (verified.caller.kind === "named") verified.caller = { ...verified.caller, helper: true };
      const binding = {
        kind: "dataset",
        datasetId: approved.datasetId,
        revision: approved.revision,
        revisionSha256: approved.revisionSha256,
        operationIds: [...new Set([...(grant?.operationIds ?? []), ...defaults])],
      };
      operations = binding.operationIds.length
        ? boundOperations(JSON.stringify(binding), binding, approved, verified.caller)
        : [];
      if (admin) {
        const held = operations;
        operations = approved.definition.operations.flatMap(
          (operation) =>
            held.find((value) => value.operationId === operation.operationId) ??
            (operation.readOnly && operation.profile !== "bulk" ? [operation] : []),
        );
      }
      token = row ? String(row.token) : "";
      discover = admin || defaults.length > 0 || grant!.discover;
    }
    const ceiling = verified.operationCeiling;
    if (ceiling)
      operations = operations.filter(
        (operation) =>
          (!ceiling.readOnlyOnly || operation.readOnly) &&
          (!ceiling.operationIds || ceiling.operationIds.includes(operation.operationId)),
      );
    return {
      authority: verified,
      revision: approved,
      operations,
      token: hash(JSON.stringify([verified, approved.revisionSha256, token, state.generation])),
      discover,
      createFields,
      linkReads,
      fieldNames,
    };
  }
  function describePermission(permission: Permission): DatasetDescription {
    return describeApprovedDataset(permission.revision, permission.operations, {
      owner: permission.authority.caller.kind === "owner" && permission.discover,
    });
  }
  // The head a press of this button claims at, while this host writes the dataset and its rules have the button.
  function pressableHead(
    raw: DatasetScope & Pick<DatasetPressInput, "tableId" | "fieldId">,
  ): DatasetCursor {
    const key = scope(raw);
    const head = journal.head(key, () => undefined);
    if (!head.active)
      throw new DatasetHostError(
        "conflict",
        "This Collection moved to a server, so its buttons can't run here.",
      );
    live(key);
    const table = revision(key).definition.tables.find(
      (candidate) => candidate.tableId === raw.tableId,
    );
    if (!table?.fields.some((field) => field.fieldId === raw.fieldId && field.type === "button"))
      throw new DatasetHostError(
        "invalid",
        "This button is not in the Collection's approved rules.",
      );
    return head.cursor;
  }
  const traces = createDatasetTraceBuffer();
  async function retireScope(key: DatasetScope): Promise<void> {
    traces.clear(key);
    await options.supervisor.retire?.(key);
    for (const [id, saved] of migrationCandidates)
      if (
        saved.candidate.expected.workspaceId === key.workspaceId &&
        saved.candidate.expected.datasetId === key.datasetId
      )
        migrationCandidates.delete(id);
  }
  const host = {
    /** For the trusted executor. Commits and presses claim through the host; deleting a dataset forgets its claims. */
    automationClaims: {
      subscribe: automations.subscribe,
      unsubscribe: automations.unsubscribe,
      subscriptions: automations.subscriptions,
      next: automations.next,
      settle: automations.settle,
      release: automations.release,
      retry: automations.retry,
      claims: automations.claims,
      claim: automations.claim,
      pruneHistory: automations.pruneHistory,
      failures: automations.failures,
      pressed: automations.pressed,
      /** Throws why this host cannot take a press of this button, as `press` would. */
      assertPressable(raw: DatasetScope & Pick<DatasetPressInput, "tableId" | "fieldId">): void {
        pressableHead(raw);
      },
      /**
       * A press of a Button field in the approved rules, on a dataset this
       * host still writes. The caller has checked who pressed and what they
       * may use.
       */
      press(
        raw: DatasetScope & DatasetPressInput,
        authorize: () => void = () => undefined,
      ): DatasetPressed {
        return automations.press({ ...raw, cursor: pressableHead(raw) }, authorize);
      },
    },
    deletionStatus(context: Context, raw: DatasetScope) {
      const key = scope(raw);
      owner(context, key);
      return {
        deleted: Boolean(
          db
            .prepare("SELECT 1 FROM dohc_dataset_deletions WHERE workspace_id=? AND dataset_id=?")
            .get(key.workspaceId, key.datasetId),
        ),
      };
    },
    deletePreview(context: Context, raw: DatasetScope & { after?: string; limit?: number }) {
      const key = scope(raw);
      return journal.captureExport({
        scope: key,
        authorize: () => {
          owner(context, key);
        },
        capture(cursor) {
          if (
            db
              .prepare(
                "SELECT active FROM dohc_dataset_journals WHERE workspace_id=? AND dataset_id=?",
              )
              .get(key.workspaceId, key.datasetId)?.active !== 1
          )
            throw new DatasetHostError("conflict", "Delete this Collection at its current host.");
          return {
            ...host.lifecycle(context, raw),
            name: revision(key).definition.name,
            cursor,
            reviewToken: reviewToken(key, cursor),
            irreversible: true as const,
          };
        },
      }).captured;
    },
    async deleteDataset(
      context: Context,
      raw: DatasetScope & { expected: DatasetCursor; reviewToken: string; acknowledge: true },
    ) {
      const key = scope(raw),
        expected = structuredClone(raw.expected);
      if (
        raw.acknowledge !== true ||
        expected.workspaceId !== key.workspaceId ||
        expected.datasetId !== key.datasetId
      )
        throw new DatasetHostError(
          "invalid",
          "Review the Collection before permanently deleting it.",
        );
      journal.destroy({
        expected,
        authorize: () => {
          owner(context, key);
        },
        cleanup() {
          revision(key);
          if (raw.reviewToken !== reviewToken(key, expected))
            throw new DatasetHostError(
              "conflict",
              "Collection access changed. Review deletion again.",
            );
          if (!lifecycle(key).archived) throw new DatasetNotArchivedError();
          if (options.deleteResources) synchronous(() => options.deleteResources!(context, key));
          automations.forget(key);
          for (const table of [
            "dohc_dataset_import_records",
            "dohc_dataset_import_metadata",
            "dohc_dataset_import_checkpoints",
            "dohc_dataset_recovered_permissions",
          ])
            db.prepare(
              `DELETE FROM ${table} WHERE import_id IN(SELECT import_id FROM dohc_dataset_imports WHERE workspace_id=? AND dataset_id=?)`,
            ).run(key.workspaceId, key.datasetId);
          db.prepare("DELETE FROM dohc_dataset_imports WHERE workspace_id=? AND dataset_id=?").run(
            key.workspaceId,
            key.datasetId,
          );
          for (const table of [
            "dohc_dataset_bindings",
            "dohc_dataset_data_grants",
            "dohc_dataset_lifecycle",
            "dohc_dataset_catalog",
            "dohc_dataset_catalog_history",
            "dohc_dataset_attempts",
            "dohc_dataset_cancelled_attempts",
            "dohc_dataset_review_generations",
          ])
            db.prepare(`DELETE FROM ${table} WHERE workspace_id=? AND dataset_id=?`).run(
              key.workspaceId,
              key.datasetId,
            );
        },
      });
      await retireScope(key);
      return { deleted: true as const, datasetId: key.datasetId };
    },
    async prepareMigration(
      context: Context,
      raw: MigrateDatasetInput,
    ): Promise<DatasetMigrationCandidate> {
      if (!options.supervisor.prepareMigration)
        throw new DatasetHostError("invalid", "This host cannot preview Collection changes.");
      const approved = verifyDatasetArtifacts(raw),
        key = scope({ workspaceId: raw.workspaceId, datasetId: approved.datasetId }),
        previous = revision(key),
        expected = { ...raw.expected },
        restore = raw.restore === true || raw.restoreRemovedField === true;
      live(key);
      // Undoing a change rolls records back, so only the Owner can.
      if (restore) owner(context, key);
      const authorityKey = governance(context, key);
      if (
        expected.workspaceId !== key.workspaceId ||
        expected.datasetId !== key.datasetId ||
        expected.approvedRevisionHash !== previous.revisionSha256 ||
        approved.revision !== previous.revision + 1
      )
        throw new DatasetHostError(
          "conflict",
          "The Collection's rules changed since this change was prepared. Prepare it again.",
        );
      const authorize = () => {
        raw.signal?.throwIfAborted();
        live(key);
        if (governance(context, key) !== authorityKey) denied();
        if (!options.isIntakeScope?.(key)) assertDatasetAttemptsCommitted(db, key);
      };
      authorize();
      const recovery = restore ? restorePoint(key, approved, raw, authorize) : undefined;
      const schemaSql = raw.schemaSql,
        source = raw.operationSource,
        migrationSql = restore ? "SELECT 1;" : text(raw.migrationSql, 256 * 1024),
        compiled = await compile(source, approved.definition.operationsPath);
      authorize();
      const candidate = await options.supervisor.prepareMigration({
        scope: key,
        expected,
        tables: previous.definition.tables.map((table) => table.sqlName),
        newTables: approved.definition.tables.map((table) => table.sqlName),
        schemaSql,
        source: compiled,
        definitionJson: JSON.stringify(approved),
        approvedRevisionHash: approved.revisionSha256,
        migrationSql,
        authorize,
        authorityKey,
        signal: raw.signal,
        ...recovery,
        ...(options.accountCheckpointStage
          ? {
              accountStage: (allocation) =>
                synchronous(() => options.accountCheckpointStage!(context, allocation)),
            }
          : {}),
      });
      authorize();
      for (const [id, saved] of migrationCandidates)
        if (
          saved.candidate.expiresAtMs <= Date.now() ||
          (saved.candidate.expected.workspaceId === key.workspaceId &&
            saved.candidate.expected.datasetId === key.datasetId)
        )
          migrationCandidates.delete(id);
      migrationCandidates.set(candidate.candidateId, {
        candidate: structuredClone(candidate),
        authorityKey,
        approved,
        previous,
        schemaSql,
        source,
        ...(restore ? { restore: true as const } : {}),
      });
      return candidate;
    },
    async approveMigration(
      context: Context,
      raw: DatasetScope & {
        candidateId: string;
        checkpointSha256: string;
        changeSha256?: string;
        approvalAgent?: ApprovalAgent | null;
        signal?: AbortSignal;
      },
      // Host-only conditions that must still hold inside this candidate's journal transaction.
      beforeCommit?: () => void,
    ): Promise<{ revision: DatasetRevision; cursor: DatasetCursor }> {
      if (!options.supervisor.approveMigration)
        throw new DatasetHostError("invalid", "This host cannot preview Collection changes.");
      const key = scope(raw),
        saved = migrationCandidates.get(text(raw.candidateId));
      if (
        !saved ||
        saved.candidate.expected.workspaceId !== key.workspaceId ||
        saved.candidate.expected.datasetId !== key.datasetId
      )
        throw new DatasetHostError(
          "conflict",
          "This preview is no longer available. Preview the change again.",
        );
      if (saved.restore) owner(context, key);
      if (saved.candidate.restoredField && !beforeCommit) denied();
      const approver = governor(context, key),
        authorityKey = governance(context, key);
      const checkAccess = () => {
        live(key);
        if (governance(context, key) !== saved.authorityKey) denied();
      };
      const authorize = () => {
        raw.signal?.throwIfAborted();
        checkAccess();
        if (!options.isIntakeScope?.(key)) assertDatasetAttemptsCommitted(db, key);
      };
      authorize();
      if (raw.changeSha256 !== undefined && raw.changeSha256 !== saved.candidate.changeSha256)
        throw new DatasetHostError("conflict", DATASET_CHANGE_EDITED);
      const cursor = await options.supervisor.approveMigration({
        scope: key,
        tables: saved.previous.definition.tables.map((table) => table.sqlName),
        candidateId: raw.candidateId,
        checkpointSha256: raw.checkpointSha256,
        approvalAgent:
          raw.approvalAgent === undefined ? undefined : parseApprovalAgent(raw.approvalAgent),
        authorityKey,
        authorize,
        authorizeAfterCommit: checkAccess,
        signal: raw.signal,
        accountStage(allocation) {
          if (options.accountCheckpointStage)
            synchronous(() => options.accountCheckpointStage!(context, allocation));
        },
        account(allocation) {
          if (beforeCommit) synchronous(beforeCommit);
          const row = db
            .prepare(
              "SELECT revision_json,artifacts_json FROM dohc_dataset_catalog WHERE workspace_id=? AND dataset_id=?",
            )
            .get(key.workspaceId, key.datasetId);
          if (
            !row ||
            parseDatasetRevision(JSON.parse(String(row.revision_json))).revisionSha256 !==
              saved.previous.revisionSha256
          )
            throw new DatasetHostError(
              "conflict",
              "The Collection's rules changed while dohc applied this change. Prepare it again.",
            );
          const revisionJson = JSON.stringify(saved.approved),
            artifactsJson = JSON.stringify({
              schemaSql: saved.schemaSql,
              operationSource: saved.source,
            }),
            delta = Buffer.byteLength(revisionJson) + Buffer.byteLength(artifactsJson) + 256,
            freedAttempts = options.isIntakeScope?.(key)
              ? pruneUncommittedDatasetAttempts(db, key)
              : 0;
          if (options.accountMigration)
            synchronous(() =>
              options.accountMigration!(context, {
                ...key,
                bytes: allocation.bytes - allocation.stagedCreditBytes + delta - freedAttempts,
                capacityBytes: allocation.capacityBytes,
                capacityDeltaBytes: allocation.capacityDeltaBytes,
              }),
            );
          db.prepare("INSERT INTO dohc_dataset_catalog_history VALUES(?,?,?,?,?)").run(
            key.workspaceId,
            key.datasetId,
            saved.previous.revision,
            row.revision_json,
            row.artifacts_json,
          );
          db.prepare(
            "UPDATE dohc_dataset_catalog SET revision_json=?,artifacts_json=? WHERE workspace_id=? AND dataset_id=?",
          ).run(revisionJson, artifactsJson, key.workspaceId, key.datasetId);
          recordApprover(key, saved.approved.revisionSha256, approver);
          generatedVerdicts.delete(saved.previous.revisionSha256);
        },
      });
      // Cancellation and new submissions cannot undo the committed approval.
      checkAccess();
      migrationCandidates.delete(raw.candidateId);
      return { revision: saved.approved, cursor };
    },
    migrationPreviewPage(
      context: Context,
      raw: DatasetScope & {
        candidateId: string;
        after?: string;
        limit?: number;
        signal?: AbortSignal;
      },
    ) {
      if (!options.supervisor.migrationPreviewPage)
        throw new DatasetHostError("invalid", "This host cannot preview Collection changes.");
      const key = scope(raw),
        saved = migrationCandidates.get(text(raw.candidateId));
      if (!saved)
        throw new DatasetHostError(
          "conflict",
          "This preview is no longer available. Preview the change again.",
        );
      const authorityKey = governance(context, key);
      const authorize = () => {
        raw.signal?.throwIfAborted();
        live(key);
        if (governance(context, key) !== saved.authorityKey) denied();
      };
      return options.supervisor.migrationPreviewPage({
        scope: key,
        tables: saved.previous.definition.tables.map((table) => table.sqlName),
        candidateId: raw.candidateId,
        authorityKey,
        authorize,
        signal: raw.signal,
        after: raw.after,
        limit: raw.limit,
      });
    },
    async discardMigration(
      context: Context,
      raw: DatasetScope & { candidateId: string; signal?: AbortSignal },
    ): Promise<void> {
      if (!options.supervisor.discardMigration)
        throw new DatasetHostError("invalid", "This host cannot preview Collection changes.");
      const key = scope(raw),
        saved = migrationCandidates.get(text(raw.candidateId));
      const authorityKey = governance(context, key);
      if (!saved) return;
      await options.supervisor.discardMigration({
        scope: key,
        tables: saved.previous.definition.tables.map((table) => table.sqlName),
        candidateId: raw.candidateId,
        authorityKey,
        signal: raw.signal,
        authorize() {
          raw.signal?.throwIfAborted();
          governor(context, key);
        },
      });
      migrationCandidates.delete(raw.candidateId);
    },
    archiveDataset(context: Context, raw: DatasetScope & { reason?: string }) {
      const key = scope(raw),
        reason = raw.reason === undefined ? "archived by owner" : text(raw.reason, 1024);
      return transaction(() => {
        owner(context, key);
        const head = db
          .prepare("SELECT active FROM dohc_dataset_journals WHERE workspace_id=? AND dataset_id=?")
          .get(key.workspaceId, key.datasetId);
        if (!head || head.active !== 1)
          throw new DatasetHostError(
            "conflict",
            "This host stopped accepting changes to this Collection, so dohc cannot archive it here.",
          );
        const current = lifecycle(key);
        if (current.archived)
          return { archived: true, generation: current.generation, reason: current.reason };
        const generation = current.generation + 1;
        chargeMetadata(context, {
          ...key,
          bytes:
            Buffer.byteLength(reason) -
            Buffer.byteLength(current.reason) +
            (current.generation === 0 ? 256 : 0),
          archiving: true,
        });
        db.prepare(
          "INSERT INTO dohc_dataset_lifecycle VALUES(?,?,?,?,?,?) ON CONFLICT(workspace_id,dataset_id) DO UPDATE SET archived=1,generation=excluded.generation,reason=excluded.reason,archived_at_ms=excluded.archived_at_ms",
        ).run(key.workspaceId, key.datasetId, 1, generation, reason, Date.now());
        generatedVerdicts.clear();
        return { archived: true, generation, reason };
      });
    },
    restoreDataset(context: Context, raw: DatasetScope) {
      const key = scope(raw);
      return transaction(() => {
        revision(key);
        owner(context, key);
        const state = lifecycle(key),
          head = db
            .prepare(
              "SELECT active FROM dohc_dataset_journals WHERE workspace_id=? AND dataset_id=?",
            )
            .get(key.workspaceId, key.datasetId);
        if (!state.archived) return { archived: false, generation: state.generation };
        if (!head || head.active !== 1)
          throw new DatasetHostError(
            "conflict",
            "This host stopped accepting changes to this Collection, so dohc cannot restore it here.",
          );
        const generation = state.generation + 1;
        chargeMetadata(context, { ...key, bytes: -Buffer.byteLength(state.reason) });
        db.prepare(
          "UPDATE dohc_dataset_lifecycle SET archived=0,generation=?,reason='',archived_at_ms=NULL WHERE workspace_id=? AND dataset_id=? AND archived=1 AND generation=?",
        ).run(generation, key.workspaceId, key.datasetId, state.generation);
        if (Number(db.prepare("SELECT changes() AS n").get()!.n) !== 1)
          throw new DatasetHostError(
            "conflict",
            "The Collection changed while dohc restored it. Try again.",
          );
        return { archived: false, generation };
      });
    },
    lifecycle(context: Context, raw: DatasetScope & { after?: string; limit?: number }) {
      const key = scope(raw);
      owner(context, key);
      const state = lifecycle(key);
      revision(key);
      const limit = raw.limit ?? 50,
        after = raw.after ?? "";
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
        throw new DatasetHostError("invalid", "Choose a page size from 1 to 100.");
      const rows = db
        .prepare(
          "SELECT app_id,length(CAST(binding_json AS BLOB)) AS bytes FROM dohc_dataset_bindings WHERE workspace_id=? AND dataset_id=? AND app_id>? ORDER BY app_id LIMIT ?",
        )
        .all(key.workspaceId, key.datasetId, after, limit + 1);
      const apps: Array<{ appId: string; binding: AppDatasetBinding }> = [];
      let bytes = 0;
      for (const row of rows.slice(0, limit)) {
        const size = Number(row.bytes) + Buffer.byteLength(String(row.app_id));
        if (size > 1024 * 1024)
          throw new DatasetHostError(
            "invalid",
            "This app's Collection access is too large. Choose fewer actions or fields.",
          );
        if (bytes + size > 1024 * 1024) break;
        const binding = db
          .prepare(
            "SELECT binding_json FROM dohc_dataset_bindings WHERE workspace_id=? AND dataset_id=? AND app_id=?",
          )
          .get(key.workspaceId, key.datasetId, row.app_id)!;
        apps.push({ appId: String(row.app_id), binding: JSON.parse(String(binding.binding_json)) });
        bytes += size;
      }
      return { ...state, apps, nextCursor: rows.length > apps.length ? apps.at(-1)!.appId : null };
    },
    recoveryStatus(context: Context, raw: DatasetScope & { transferId: string }) {
      const key = scope(raw);
      const installer = recoveryInstaller();
      return installer.status({
        ...key,
        transferId: raw.transferId,
        authorize: () => {
          owner(context, key);
        },
      });
    },
    async discardRecovery(context: Context, raw: DatasetScope & { transferId: string }) {
      const key = scope(raw);
      const installer = recoveryInstaller();
      await installer.discard(context, {
        ...key,
        transferId: raw.transferId,
        authorize: () => {
          owner(context, key);
        },
      });
    },
    claimRecovery(
      context: Context,
      raw: DatasetScope & {
        transferId: string;
        sourceCursor: DatasetCursor;
        manifestSha256: string;
        oldHostStopped: true;
        signal?: AbortSignal;
      },
    ) {
      const key = scope(raw),
        recovery = options.recovery;
      if (!recovery?.install?.allowOwnerRecoveryClaim || raw.oldHostStopped !== true)
        throw new DatasetHostError(
          "invalid",
          "Confirm that you stopped the old host before restoring this Collection.",
        );
      const { authorize } = captureOwner(context, key, raw.signal);
      return recoveryInstaller().claim(context, { ...raw, ...key, authorize });
    },
    async prepareRecovery(
      context: Context,
      raw: {
        workspaceId: string;
        transferId: string;
        manifestSha256: string;
        stream: AsyncIterable<Uint8Array>;
        signal?: AbortSignal;
      },
    ) {
      const recovery = options.recovery;
      if (!recovery?.install?.allowOwnerRecoveryClaim)
        throw new DatasetHostError(
          "invalid",
          "This host cannot restore Collections from a recovery file.",
        );
      const { authorize } = captureOwner(context, { workspaceId: raw.workspaceId }, raw.signal);
      const staged = await stageDatasetRecovery({
        ...raw,
        stagingParent: await recovery.directory(),
        expectedManifestSha256: raw.manifestSha256,
        limits: recovery.limits,
        authorize,
      });
      const validated = await validateDatasetRecovery({
        staged,
        authorize,
        signal: raw.signal,
        runtime: options.persistentRuntime,
        compileOperations: options.compileOperations,
      });
      try {
        const key = scope(validated.manifest.cursor);
        if (key.workspaceId !== raw.workspaceId)
          throw new DatasetHostError("invalid", "This recovery file belongs to another workspace.");
        const installer = recoveryInstaller();
        // Installation and authority claim are separate durable steps. Opening
        // the identical archive recovers the saved identity after a restart;
        // the owner still must confirm the old host stopped before claiming.
        const installed = db
          .prepare(
            "SELECT import_id FROM dohc_dataset_imports WHERE workspace_id=? AND dataset_id=? AND manifest_hash=? AND phase='installed'",
          )
          .get(key.workspaceId, key.datasetId, raw.manifestSha256);
        const saved = installed
          ? installer.status({ ...key, transferId: String(installed.import_id), authorize })
          : null;
        if (saved && equalRecoveryCursor(saved.sourceCursor, validated.manifest.cursor)) {
          return {
            ...saved,
            revision: parseDatasetRevision(JSON.parse(validated.catalog.revisionJson)),
            dispose: () => validated.dispose(),
            async install() {
              const current = installer.status({ ...key, transferId: saved.transferId, authorize });
              if (
                !current ||
                current.manifestSha256 !== saved.manifestSha256 ||
                !equalRecoveryCursor(current.sourceCursor, saved.sourceCursor)
              ) {
                throw new DatasetHostError(
                  "conflict",
                  "This recovery file differs from the one you started restoring. Choose the same file, or cancel the recovery.",
                );
              }
              return current;
            },
          };
        }
        const assertAbsent = () => {
          journal.assertNotDeleted(key, authorize);
          if (
            db
              .prepare("SELECT 1 FROM dohc_dataset_journals WHERE workspace_id=? AND dataset_id=?")
              .get(key.workspaceId, key.datasetId) ||
            db
              .prepare("SELECT 1 FROM dohc_dataset_catalog WHERE workspace_id=? AND dataset_id=?")
              .get(key.workspaceId, key.datasetId)
          )
            throw new DatasetHostError(
              "conflict",
              "This Collection already exists. Recovery does not replace existing data.",
            );
        };
        assertAbsent();
        return {
          transferId: raw.transferId,
          manifestSha256: raw.manifestSha256,
          sourceCursor: structuredClone(validated.manifest.cursor),
          revision: parseDatasetRevision(JSON.parse(validated.catalog.revisionJson)),
          dispose: () => validated.dispose(),
          async install() {
            assertAbsent();
            return installer.install(context, {
              transferId: raw.transferId,
              manifestSha256: raw.manifestSha256,
              recovery: validated,
              authorize,
            });
          },
        };
      } catch (error) {
        await validated.dispose();
        throw error;
      }
    },
    async importRecovery(
      context: Context,
      raw: DatasetScope & {
        transferId: string;
        sourceCursor: DatasetCursor;
        manifestSha256: string;
        stream: AsyncIterable<Uint8Array>;
        activate?: boolean;
        signal?: AbortSignal;
      },
    ) {
      const key = scope(raw),
        recovery = options.recovery;
      if (!recovery?.install)
        throw new DatasetHostError("invalid", "This host cannot restore Collections.");
      const sourceCursor = structuredClone(raw.sourceCursor),
        manifestSha256 = raw.manifestSha256,
        transferId = text(raw.transferId),
        activate = raw.activate === true;
      if (sourceCursor.workspaceId !== key.workspaceId || sourceCursor.datasetId !== key.datasetId)
        throw new DatasetHostError("invalid", "This recovery file holds a different Collection.");
      const { authorize: owns } = captureOwner(context, key);
      const authorize = () => {
        raw.signal?.throwIfAborted();
        owns();
      };
      const installer = recoveryInstaller();
      const prior = installer.status({ ...key, transferId, authorize });
      if (prior) {
        if (
          prior.manifestSha256 !== manifestSha256 ||
          !equalRecoveryCursor(prior.sourceCursor, sourceCursor)
        )
          throw new DatasetHostError(
            "conflict",
            "This recovery file differs from the one you started restoring. Choose the same file, or cancel the recovery.",
          );
        return activate
          ? installer.claim(context, {
              ...key,
              transferId,
              sourceCursor,
              manifestSha256,
              authorize,
            })
          : prior;
      }
      const staged = await stageDatasetRecovery({
        stream: raw.stream,
        stagingParent: await recovery.directory(),
        expectedManifestSha256: manifestSha256,
        limits: recovery.limits,
        signal: raw.signal,
        authorize,
      });
      const validated = await validateDatasetRecovery({
        staged,
        authorize,
        signal: raw.signal,
        runtime: options.persistentRuntime,
        compileOperations: options.compileOperations,
      });
      try {
        if (!equalRecoveryCursor(validated.manifest.cursor, sourceCursor))
          throw new DatasetHostError(
            "conflict",
            "This recovery file is from a different point in the Collection's history.",
          );
        if (activate && validated.manifest.sourceState !== "fenced")
          throw new DatasetHostError(
            "invalid",
            "This recovery file was saved while the Collection still accepted changes, so it cannot move the Collection. Publish the Collection's app to your sharing server to move it.",
          );
        // A request cut off by its deadline or its caller still clears its copy, so the next try starts again.
        const result = await installer.install(context, {
          transferId,
          manifestSha256,
          recovery: validated,
          authorize,
          authorizeCleanup: owns,
        });
        return activate
          ? installer.claim(context, {
              ...key,
              transferId,
              sourceCursor,
              manifestSha256,
              authorize,
            })
          : result;
      } finally {
        await validated.dispose();
      }
    },
    ...createDatasetReplicaHost({
      journal,
      owner(context: Context, key: DatasetScope) {
        const authority = owner(context, key);
        live(key);
        return authority;
      },
    }),
    async exportRecovery(
      context: Context,
      raw: DatasetScope & { signal?: AbortSignal; includeAttribution?: boolean },
    ) {
      const key = scope(raw),
        recovery = options.recovery;
      if (!recovery) throw new DatasetHostError("invalid", "This host cannot export Collections.");
      if (Boolean(recovery.captureAttachments) !== Boolean(recovery.openAttachment))
        throw new Error("Dataset recovery attachments require capture and read callbacks.");
      const { principal, authorize } = captureOwner(context, key);
      return prepareDatasetRecoveryExport({
        db,
        journal,
        scope: key,
        directory: await recovery.directory(),
        limits: recovery.limits,
        includeAttribution: raw.includeAttribution,
        ownerUserId: principal.person,
        signal: raw.signal,
        authorize,
        attachments:
          recovery.captureAttachments && recovery.openAttachment
            ? {
                capture: (cursor) => recovery.captureAttachments!(context, key, cursor),
                open: (file) => recovery.openAttachment!(context, key, file),
              }
            : undefined,
      });
    },
    /** Trusted host admission only; adapters must not publish this unfiltered metadata. */
    authorize(
      context: Context,
      raw: Pick<
        InvokeDatasetInput,
        "workspaceId" | "datasetId" | "revision" | "revisionSha256" | "operationId" | "access"
      >,
    ) {
      const key = scope(raw),
        permitted = permissions(context, key, access(raw.access)),
        operation = permitted.operations.find(
          (operation) => operation.operationId === text(raw.operationId),
        );
      resolveCompatibleDatasetRevision(db, key, raw, permitted.revision);
      if (!operation) denied();
      return { authority: permitted.authority, revision: permitted.revision, operation };
    },
    /**
     * `records`, from another copy of this Collection at the same approved rules,
     * start it here with those records in place of none. Its journal still begins
     * here, so that copy's History, retries and files don't come along.
     */
    async activate(
      context: Context,
      raw: ActivateDatasetInput,
      records?: Uint8Array,
    ): Promise<DatasetRevision> {
      const approved = verifyDatasetArtifacts(raw),
        key = scope({ workspaceId: raw.workspaceId, datasetId: approved.datasetId });
      if (!records && approved.revision !== 1)
        throw new Error(
          "A new Collection's rules must be revision 1. Change existing rules with a Collection change.",
        );
      const schemaSql = raw.schemaSql,
        source = raw.operationSource,
        capacityBytes = raw.capacityBytes,
        signal = raw.signal;
      const approver = governor(context, key),
        authorityKey = governance(context, key);
      const authorize = () => {
        signal?.throwIfAborted();
        if (governance(context, key) !== authorityKey) denied();
      };
      journal.assertNotDeleted(key, authorize);
      const existing = db
        .prepare(
          "SELECT revision_json FROM dohc_dataset_catalog WHERE workspace_id=? AND dataset_id=?",
        )
        .get(key.workspaceId, key.datasetId);
      if (existing && records)
        throw new DatasetHostError("conflict", "This workspace already has this Collection.");
      if (existing) {
        const current = parseDatasetRevision(JSON.parse(String(existing.revision_json)));
        if (current.revisionSha256 !== approved.revisionSha256)
          throw new DatasetHostError(
            "conflict",
            "This Collection's rules are already approved. Review a Collection change to change them.",
          );
        const currentHead = journal.head(key, authorize);
        if (
          !currentHead.active ||
          currentHead.cursor.approvedRevisionHash !== current.revisionSha256
        )
          throw new Error(
            "This host stopped accepting changes to this Collection. Its owner can publish its app again to finish moving it, or finish restoring it from its recovery file.",
          );
        authorize();
        return current;
      }
      const compiledSource = await compile(source, approved.definition.operationsPath);
      const checkpoint =
        records ??
        (await initializeAppDatabase(
          {
            schemaSql,
            tables: approved.definition.tables.map((table) => table.sqlName),
            signal,
            journaled: true,
          },
          options.runtime,
        ));
      authorize();
      journal.initialize({
        scope: key,
        hostEpoch: randomUUID(),
        approvedRevisionHash: approved.revisionSha256,
        source: compiledSource,
        schemaSql,
        definitionJson: JSON.stringify(approved),
        checkpoint,
        capacityBytes,
        approvalAgent:
          raw.approvalAgent === undefined ? undefined : parseApprovalAgent(raw.approvalAgent),
        authorize,
        account(allocation) {
          const revisionJson = JSON.stringify(approved),
            artifactsJson = JSON.stringify({ schemaSql, operationSource: source });
          if (options.accountCreation)
            synchronous(() =>
              options.accountCreation!(context, {
                ...key,
                ...allocation,
                bytes:
                  allocation.bytes +
                  Buffer.byteLength(revisionJson) +
                  Buffer.byteLength(artifactsJson) +
                  512,
              }),
            );
          db.prepare("INSERT INTO dohc_dataset_catalog VALUES(?,?,?,?)").run(
            key.workspaceId,
            key.datasetId,
            revisionJson,
            artifactsJson,
          );
          recordApprover(key, approved.revisionSha256, approver);
        },
      });
      authorize();
      return approved;
    },
    async migrate(
      context: Context,
      raw: MigrateDatasetInput,
    ): Promise<{ revision: DatasetRevision; cursor: DatasetCursor }> {
      if (raw.restoreRemovedField) denied();
      if (options.accountMigration && !options.accountCheckpointStage)
        throw new Error("Dataset migration requires checkpoint staging quota accounting.");
      const approved = verifyDatasetArtifacts(raw),
        key = scope({ workspaceId: raw.workspaceId, datasetId: approved.datasetId });
      const expected = { ...raw.expected },
        migrationSql = text(raw.migrationSql, 256 * 1024),
        schemaSql = raw.schemaSql,
        source = raw.operationSource,
        signal = raw.signal;
      live(key);
      const generation = lifecycle(key).generation;
      const captured = owner(context, key),
        ownerToken = JSON.stringify(captured),
        previous = revision(key);
      if (
        expected.workspaceId !== key.workspaceId ||
        expected.datasetId !== key.datasetId ||
        expected.approvedRevisionHash !== previous.revisionSha256 ||
        approved.revision !== previous.revision + 1
      ) {
        throw new DatasetHostError(
          "conflict",
          "The Collection's rules changed since this change was prepared. Prepare it again.",
        );
      }
      const authorize = () => {
        signal?.throwIfAborted();
        live(key);
        if (
          lifecycle(key).generation !== generation ||
          JSON.stringify(owner(context, key)) !== ownerToken
        )
          denied();
        assertDatasetAttemptsCommitted(db, key);
      };
      authorize();
      const compiledSource = await compile(source, approved.definition.operationsPath);
      authorize();
      const cursor = await options.supervisor.migrate({
        scope: key,
        expected,
        tables: previous.definition.tables.map((table) => table.sqlName),
        newTables: approved.definition.tables.map((table) => table.sqlName),
        schemaSql,
        source: compiledSource,
        definitionJson: JSON.stringify(approved),
        approvedRevisionHash: approved.revisionSha256,
        migrationSql,
        signal,
        authorize,
        accountStage(allocation) {
          if (options.accountCheckpointStage)
            synchronous(() => options.accountCheckpointStage!(context, allocation));
        },
        account(allocation) {
          const row = db
            .prepare(
              "SELECT revision_json,artifacts_json FROM dohc_dataset_catalog WHERE workspace_id=? AND dataset_id=?",
            )
            .get(key.workspaceId, key.datasetId);
          if (
            !row ||
            parseDatasetRevision(JSON.parse(String(row.revision_json))).revisionSha256 !==
              previous.revisionSha256
          )
            throw new Error(
              "The Collection's rules changed while dohc applied this change. Prepare it again.",
            );
          const revisionJson = JSON.stringify(approved),
            artifactsJson = JSON.stringify({ schemaSql, operationSource: source });
          const delta = Buffer.byteLength(revisionJson) + Buffer.byteLength(artifactsJson) + 256;
          if (options.accountMigration)
            synchronous(() =>
              options.accountMigration!(context, {
                ...key,
                bytes: allocation.bytes - allocation.stagedCreditBytes + delta,
                capacityBytes: allocation.capacityBytes,
                capacityDeltaBytes: allocation.capacityDeltaBytes,
              }),
            );
          db.prepare("INSERT INTO dohc_dataset_catalog_history VALUES(?,?,?,?,?)").run(
            key.workspaceId,
            key.datasetId,
            previous.revision,
            row.revision_json,
            row.artifacts_json,
          );
          db.prepare(
            "UPDATE dohc_dataset_catalog SET revision_json=?,artifacts_json=? WHERE workspace_id=? AND dataset_id=?",
          ).run(revisionJson, artifactsJson, key.workspaceId, key.datasetId);
          if (captured.caller.kind === "owner")
            recordApprover(key, approved.revisionSha256, {
              role: "owner",
              userId: captured.caller.userId,
              token: ownerToken,
            });
          generatedVerdicts.delete(previous.revisionSha256);
        },
      });
      return { revision: approved, cursor };
    },
    setBinding(
      context: Context,
      raw: DatasetScope & { appId: string; binding: AppDatasetBinding | null },
      commitPublication?: () => void,
    ): void {
      host.setBindings(
        context,
        {
          workspaceId: raw.workspaceId,
          operations: [{ datasetId: raw.datasetId, appId: raw.appId, binding: raw.binding }],
        },
        commitPublication,
      );
    },
    setBindings(
      context: Context,
      raw: {
        workspaceId: string;
        operations: ReadonlyArray<{
          datasetId: string;
          appId: string;
          binding: AppDatasetBinding | null;
        }>;
      },
      commitPublication?: () => void,
    ): void {
      const workspaceId = text(raw.workspaceId);
      const operations = raw.operations.map((entry) => ({
        key: scope({ workspaceId, datasetId: entry.datasetId }),
        appId: text(entry.appId),
        binding: entry.binding,
      }));
      if (operations.length === 0)
        throw new DatasetHostError("invalid", "Choose at least one Collection binding.");
      transaction(() => {
        for (const { key, appId, binding: rawBinding } of operations) {
          owner(context, key);
          if (rawBinding !== null) live(key);
          const approved = revision(key);
          const existing = db
            .prepare(
              "SELECT binding_json FROM dohc_dataset_bindings WHERE workspace_id=? AND dataset_id=? AND app_id=?",
            )
            .get(key.workspaceId, key.datasetId, appId);
          const previousBytes = existing
            ? Buffer.byteLength(String(existing.binding_json)) + Buffer.byteLength(appId) + 256
            : 0;
          if (rawBinding === null) {
            chargeMetadata(context, { ...key, bytes: -previousBytes });
            db.prepare(
              "DELETE FROM dohc_dataset_bindings WHERE workspace_id=? AND dataset_id=? AND app_id=?",
            ).run(key.workspaceId, key.datasetId, appId);
          } else {
            let freedAttempts = 0;
            if (!existing) {
              if (options.isIntakeScope?.(key)) {
                freedAttempts = pruneUncommittedDatasetAttempts(db, key, appId);
              } else if (hasUncommittedDatasetAttempts(db, key, appId)) {
                throw new DatasetBindingPendingAttemptError();
              }
            }
            const binding = parseDatasetBinding(rawBinding, approved, generatedRevision);
            const json = JSON.stringify(binding);
            chargeMetadata(context, {
              ...key,
              bytes:
                Buffer.byteLength(json) +
                Buffer.byteLength(appId) +
                256 -
                previousBytes -
                freedAttempts,
            });
            db.prepare(
              "INSERT INTO dohc_dataset_bindings VALUES(?,?,?,?,?) ON CONFLICT(workspace_id,dataset_id,app_id) DO UPDATE SET binding_json=excluded.binding_json,token=excluded.token",
            ).run(key.workspaceId, key.datasetId, appId, json, randomUUID());
          }
        }
        if (commitPublication) synchronous(commitPublication);
        for (const { key } of operations) owner(context, key);
      });
    },
    setDataGrant(
      context: Context,
      raw: DatasetScope & { principalKey: string; grant: DatasetDataGrant | null },
    ): void {
      host.setDataGrants(context, [raw]);
    },
    /** Sets each grant, then runs `commit`, in one transaction: all of them land or none do. */
    setDataGrants(
      context: Context,
      entries: ReadonlyArray<
        DatasetScope & { principalKey: string; grant: DatasetDataGrant | null }
      >,
      commit?: () => void,
    ): void {
      const scoped = entries.map((raw) => ({
        raw,
        key: scope(raw),
        principalKey: text(raw.principalKey),
      }));
      transaction(() => {
        for (const { raw, key, principalKey } of scoped) setOne(raw, key, principalKey);
        if (commit) synchronous(commit);
      });
      function setOne(
        raw: (typeof entries)[number],
        key: DatasetScope,
        principalKey: string,
      ): void {
        owner(context, key);
        if (raw.grant !== null) live(key);
        const approved = revision(key);
        const existing = db
          .prepare(
            "SELECT grant_json FROM dohc_dataset_data_grants WHERE workspace_id=? AND dataset_id=? AND principal_key=?",
          )
          .get(key.workspaceId, key.datasetId, principalKey);
        const previousBytes = existing
          ? Buffer.byteLength(String(existing.grant_json)) + Buffer.byteLength(principalKey) + 256
          : 0;
        if (raw.grant === null) {
          chargeMetadata(context, { ...key, bytes: -previousBytes });
          db.prepare(
            "DELETE FROM dohc_dataset_data_grants WHERE workspace_id=? AND dataset_id=? AND principal_key=?",
          ).run(key.workspaceId, key.datasetId, principalKey);
        } else {
          if (
            typeof raw.grant.discover !== "boolean" ||
            Object.keys(raw.grant).some(
              (key) => !["operationIds", "discover", "revision", "revisionSha256"].includes(key),
            )
          )
            throw new Error("Invalid Collection access.");
          if (
            raw.grant.revision !== approved.revision ||
            raw.grant.revisionSha256 !== approved.revisionSha256
          )
            throw new DatasetHostError(
              "conflict",
              "The Collection's rules changed after you chose this access. Choose it again.",
            );
          const binding = parseDatasetBinding(
            {
              kind: "dataset",
              datasetId: approved.datasetId,
              revision: approved.revision,
              revisionSha256: approved.revisionSha256,
              operationIds: raw.grant.operationIds,
            },
            approved,
          );
          if (
            approved.definition.operations.some(
              (operation) =>
                binding.operationIds.includes(operation.operationId) &&
                operation.access === "owner",
            )
          )
            throw new DatasetHostError(
              "invalid",
              "Owner-only Collection actions cannot be granted to anyone else.",
            );
          const json = JSON.stringify({
            operationIds: binding.operationIds,
            discover: raw.grant.discover,
            revision: approved.revision,
            revisionSha256: approved.revisionSha256,
          });
          chargeMetadata(context, {
            ...key,
            bytes: Buffer.byteLength(json) + Buffer.byteLength(principalKey) + 256 - previousBytes,
          });
          db.prepare(
            "INSERT INTO dohc_dataset_data_grants VALUES(?,?,?,?,?) ON CONFLICT(workspace_id,dataset_id,principal_key) DO UPDATE SET grant_json=excluded.grant_json,token=excluded.token",
          ).run(key.workspaceId, key.datasetId, principalKey, json, randomUUID());
        }
        owner(context, key);
      }
    },
    describe(
      context: Context,
      raw: DatasetScope & { includeArchived?: boolean },
    ): DatasetDescription {
      const key = scope(raw);
      // Before access, so an archived one is hidden too, not refused as archived.
      if (unclaimed(key)) denied();
      if (raw.includeArchived) owner(context, key);
      const permitted = permissions(context, key, { kind: "data" }, raw.includeArchived === true);
      if (!permitted.discover) denied();
      const archived = lifecycle(key).archived;
      return {
        ...describePermission(permitted),
        archived,
        ...(archived ? { operations: [] } : {}),
      };
    },
    /** Look up only this principal's direct data writes. An operation name can be reused after a migration. */
    savedCreate(
      context: Context,
      raw: DatasetScope & { tableId: string; idempotencyKey: string },
      authorize: () => void,
    ): boolean {
      const key = scope(raw),
        through = access();
      return readTransaction(() => {
        if (unclaimed(key)) denied();
        const permitted = permissions(context, key, through);
        if (!permitted.discover) denied();
        const receipt = journal.receiptOperation({
          scope: key,
          callerKey: hash(JSON.stringify([permitted.authority.principalKey, through])),
          idempotencyKey: raw.idempotencyKey,
          authorize,
        });
        if (!receipt) return false;
        let approved = permitted.revision;
        if (approved.revisionSha256 !== receipt.approvedRevisionHash) {
          const row = stmt(
            "SELECT revision_json FROM dohc_dataset_catalog_history WHERE workspace_id=? AND dataset_id=? AND json_extract(revision_json,'$.revisionSha256')=?",
          ).get(key.workspaceId, key.datasetId, receipt.approvedRevisionHash);
          if (!row)
            throw new DatasetHostError("conflict", "This Collection's saved rules are missing.");
          approved = storedRevision(String(row.revision_json));
        }
        return approved.definition.operations.some(
          (op) =>
            op.name === receipt.operation && op.kind === "create" && op.tableId === raw.tableId,
        );
      });
    },
    /** Which run of saved changes the Collection is on. Restoring it starts another. For a caller already let in. */
    hostEpoch(raw: DatasetScope): string {
      return journal.head(scope(raw), () => undefined).cursor.hostEpoch;
    },
    /** Every Collection the store keeps in the workspace, archived and still importing included. */
    keptDatasetIds(context: Context, raw: { workspaceId: string }): string[] {
      const workspaceId = text(raw.workspaceId);
      owner(context, { workspaceId });
      return db
        .prepare(
          "SELECT dataset_id FROM dohc_dataset_catalog WHERE workspace_id=? UNION SELECT dataset_id FROM dohc_dataset_imports WHERE workspace_id=?",
        )
        .all(workspaceId, workspaceId)
        .map((row) => String(row.dataset_id));
    },
    list(
      context: Context,
      raw: { workspaceId: string; after?: string; limit?: number; includeArchived?: boolean },
    ): { datasets: Array<DatasetDescription & { archived: boolean }>; nextCursor: string | null } {
      const workspaceId = text(raw.workspaceId),
        after = raw.after === undefined ? "" : text(raw.after),
        limit = raw.limit ?? 50;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
        throw new DatasetHostError("invalid", "Choose a page size from 1 to 100.");
      // A named caller reaches a Collection by its own grant or by its level's defaults; permissions decides each.
      const verified = authority(context, { workspaceId }, { kind: "data" });
      const includeArchived = raw.includeArchived === true;
      if (includeArchived && verified.caller.kind !== "owner") denied();
      const page = (from: string) =>
        db
          .prepare(
            `SELECT c.dataset_id FROM dohc_dataset_catalog c LEFT JOIN dohc_dataset_lifecycle l ON l.workspace_id=c.workspace_id AND l.dataset_id=c.dataset_id WHERE c.workspace_id=? AND c.dataset_id>? AND (?=1 OR COALESCE(l.archived,0)=0) AND ${CLAIMED} ORDER BY c.dataset_id LIMIT ?`,
          )
          .all(workspaceId, from, includeArchived ? 1 : 0, limit + 1);
      const datasets: Array<DatasetDescription & { archived: boolean }> = [];
      let bytes = 0,
        more = false,
        from = after;
      scan: for (let rows = page(from); rows.length > 0; rows = page(from)) {
        for (const row of rows) {
          const key = { workspaceId, datasetId: (from = String(row.dataset_id)) };
          let permitted: Permission;
          try {
            permitted = permissions(context, key, { kind: "data" }, includeArchived);
          } catch (error) {
            if (
              verified.caller.kind !== "owner" &&
              error instanceof DatasetHostError &&
              (error.code === "not_authorized" || error.code === "conflict")
            )
              continue;
            throw error;
          }
          if (!permitted.discover) continue;
          const description = {
              ...describePermission(permitted),
              archived: lifecycle(key).archived,
            },
            size = Buffer.byteLength(JSON.stringify(description));
          if (datasets.length === limit || bytes + size > 1024 * 1024) {
            more = true;
            break scan;
          }
          datasets.push(description);
          bytes += size;
        }
        if (rows.length <= limit) break;
      }
      return { datasets, nextCursor: more ? datasets.at(-1)!.datasetId : null };
    },
    /** Every unarchived dataset's id, owner only, without reading any dataset's rules. */
    datasetIds(context: Context, raw: { workspaceId: string }): string[] {
      const workspaceId = text(raw.workspaceId);
      owner(context, { workspaceId });
      return db
        .prepare(
          "SELECT c.dataset_id FROM dohc_dataset_catalog c LEFT JOIN dohc_dataset_lifecycle l ON l.workspace_id=c.workspace_id AND l.dataset_id=c.dataset_id WHERE c.workspace_id=? AND COALESCE(l.archived,0)=0 ORDER BY c.dataset_id",
        )
        .all(workspaceId)
        .map((row) => String(row.dataset_id));
    },
    /** The approved revision alone, without its source artifacts. */
    approvedRevision(context: Context, raw: DatasetScope): DatasetRevision {
      const key = scope(raw);
      owner(context, key);
      return revision(key);
    },
    approvedArtifacts(context: Context, raw: DatasetScope) {
      const key = scope(raw);
      const current = journal.head(key, () => {
        governor(context, key);
      });
      const approved = revision(key);
      return {
        revision: approved,
        ...approvedSource(key, approved),
        active: current.active && !lifecycle(key).archived,
        cursor: current.cursor,
        checkpointSha256: current.checkpointSha256,
      };
    },
    /** Who approved the rules the Collection runs now, or null when no approval was recorded. */
    approval(context: Context, raw: DatasetScope) {
      const key = scope(raw);
      return readTransaction(() => {
        governor(context, key);
        const { revisionSha256 } = revision(key);
        return { revisionSha256, approvedBy: readDatasetApprover(db, key, revisionSha256) };
      });
    },
    /** The owner approves the rules the Collection runs now again, without changing them. */
    confirmApproval(context: Context, raw: DatasetScope & { revisionSha256: string }) {
      const key = scope(raw);
      return transaction(() => {
        const by = governor(context, key);
        if (by.role !== "owner") denied();
        live(key);
        const { revisionSha256 } = revision(key);
        if (revisionSha256 !== raw.revisionSha256)
          throw new DatasetHostError(
            "conflict",
            "This Collection's rules changed. Review them again before you approve them.",
          );
        recordApprover(key, revisionSha256, by);
        return { revisionSha256, approvedBy: readDatasetApprover(db, key, revisionSha256) };
      });
    },
    history(
      context: Context,
      raw: DatasetScope & {
        beforeRevision?: number;
        limit?: number;
        metadataOnly?: boolean;
        /** Older clients would turn a receipt into an unguarded edit. */
        omitUndo?: boolean;
        tables?: boolean;
      },
    ) {
      const key = scope(raw),
        limit = raw.limit ?? 50;
      if (
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 100 ||
        (raw.beforeRevision !== undefined &&
          (!Number.isSafeInteger(raw.beforeRevision) || raw.beforeRevision < 1))
      )
        throw new DatasetHostError("invalid", "Invalid Collection history page.");
      const { approved, page, head } = transaction(() => {
        owner(context, key);
        const approved = raw.metadataOnly ? undefined : revision(key);
        const head = db
          .prepare(
            "SELECT revision,digest,checkpoint_revision FROM dohc_dataset_journals WHERE workspace_id=? AND dataset_id=?",
          )
          .get(key.workspaceId, key.datasetId);
        if (!head) throw new DatasetHostError("conflict", "Collection history is unavailable.");
        const before = raw.beforeRevision ?? Number.MAX_SAFE_INTEGER;
        const page = readDatasetHistory(
          db,
          key,
          raw.omitUndo ? undefined : approved,
          before,
          limit,
          raw.metadataOnly,
          raw.tables,
        );
        const name = raw.metadataOnly
          ? preparedStatement(
              db,
              "SELECT json_extract(revision_json,'$.definition.name') AS name FROM dohc_dataset_catalog WHERE workspace_id=? AND dataset_id=?",
            ).get(key.workspaceId, key.datasetId)?.name
          : undefined;
        owner(context, key);
        return {
          head,
          approved,
          page: {
            datasetId: key.datasetId,
            headRevision: Number(head.revision),
            ...page,
            ...(raw.metadataOnly
              ? {
                  lineage: datasetHistoryLineage(db, key),
                  name: String(name ?? key.datasetId),
                  archived: lifecycle(key).archived,
                }
              : {}),
          },
        };
      });
      if (!approved || !page.entries.some((entry) => entry.undo)) return page;
      // Only ask for a suffix that can reach the head. Older edits keep their previous values.
      const first = Math.max(
        Number(head.checkpoint_revision) + 1,
        page.headRevision - CHANGES_MAX_EVENTS + 1,
      );
      const wanted = new Set(
        page.entries.flatMap((entry) =>
          entry.undo && entry.revision >= first ? [entry.revision] : [],
        ),
      );
      const snapshotDigest = String(head.digest);
      const edits = currentEdits(key, approved, wanted, () => owner(context, key), snapshotDigest);
      if (!edits) return page;
      return {
        ...page,
        snapshotDigest,
        entries: page.entries.map((entry) => {
          const undo = edits.get(entry.revision);
          return undo ? { ...entry, undo } : entry;
        }),
      };
    },
    historyRevision(context: Context, raw: DatasetScope & { revisionSha256: string }) {
      const key = scope(raw);
      return transaction(() => {
        owner(context, key);
        revision(key);
        const result = readDatasetHistoryRevision(db, key, raw.revisionSha256);
        owner(context, key);
        return result;
      });
    },
    pendingAttempts(context: Context, raw: DatasetScope & { after?: number; limit?: number }) {
      const key = scope(raw);
      return transaction(() => {
        owner(context, key);
        revision(key);
        const result = reviewDatasetAttempts(db, key, raw.after, raw.limit);
        owner(context, key);
        return result;
      });
    },
    reconcileAttempt(
      context: Context,
      raw: DatasetScope & { reference: string; acknowledge: true },
    ) {
      const key = scope(raw);
      if (raw.acknowledge !== true)
        throw new DatasetHostError("invalid", "Review this response before clearing its retry.");
      return transaction(() => {
        owner(context, key);
        revision(key);
        const bytes = reconcileDatasetAttempt(db, key, raw.reference);
        if (bytes) chargeMetadata(context, { ...key, bytes: -bytes });
        owner(context, key);
        return { cleared: true as const };
      });
    },
    cancelAttempt(context: Context, raw: DatasetScope & { reference: string; acknowledge: true }) {
      const key = scope(raw);
      if (raw.acknowledge !== true)
        throw new DatasetHostError("invalid", "Review this response before cancelling it.");
      return transaction(() => {
        owner(context, key);
        revision(key);
        const bytes = cancelDatasetAttempt(db, key, raw.reference);
        if (bytes) chargeMetadata(context, { ...key, bytes });
        owner(context, key);
        return { cancelled: true as const };
      });
    },
    permissions(context: Context, raw: DatasetScope & { after?: string; limit?: number }) {
      const key = scope(raw),
        after = raw.after === undefined ? "" : text(raw.after, 1024),
        limit = raw.limit ?? 50;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
        throw new DatasetHostError("invalid", "Choose a page size from 1 to 100.");
      owner(context, key);
      const approved = revision(key);
      const rows = db
        .prepare(`SELECT 'app:'||app_id AS cursor,app_id AS principal,binding_json AS metadata,'app' AS kind
          FROM dohc_dataset_bindings WHERE workspace_id=? AND dataset_id=? AND 'app:'||app_id>?
          UNION ALL SELECT 'data:'||principal_key AS cursor,principal_key AS principal,grant_json AS metadata,'data' AS kind
          FROM dohc_dataset_data_grants WHERE workspace_id=? AND dataset_id=? AND 'data:'||principal_key>?
          ORDER BY cursor LIMIT ?`)
        .all(
          key.workspaceId,
          key.datasetId,
          after,
          key.workspaceId,
          key.datasetId,
          after,
          limit + 1,
        );
      const selected = rows.slice(0, limit);
      return {
        permissions: selected.map((row) => {
          const metadata = JSON.parse(String(row.metadata));
          return {
            kind: String(row.kind) as "app" | "data",
            principal: String(row.principal),
            current: (() => {
              try {
                resolveCompatibleDatasetRevision(db, key, metadata, approved);
                return true;
              } catch (error) {
                if (error instanceof DatasetHostError && error.code === "conflict") return false;
                throw error;
              }
            })(),
            metadata,
          };
        }),
        nextCursor: rows.length > limit ? String(selected.at(-1)!.cursor) : null,
      };
    },
    /**
     * Runs one approved write for many rows and commits them together. Each row keeps the
     * event, receipt, automation claims and refusal it gets from `invoke`, and answers its
     * own outcome. A row's retry key works in either.
     */
    async invokeMany(
      context: Context,
      raw: InvokeManyDatasetInput,
    ): Promise<{ rows: DatasetRowOutcome[] }> {
      const key = scope(raw),
        through = access(undefined),
        operationId = text(raw.operationId),
        permitted = permissions(context, key, through),
        { authority } = permitted;
      if (authority.caller.kind !== "owner" || !options.supervisor.invokeMany) denied();
      const resolvedRevision = resolveCompatibleDatasetRevision(db, key, raw, permitted.revision),
        operation = permitted.operations.find((entry) => entry.operationId === operationId);
      if (!operation || (operation.profile === "bulk" && operation.access !== "owner")) denied();
      if (operation.readOnly)
        throw new DatasetHostError("invalid", "Choose an operation that changes records.");
      const contracted = approvedOperation(permitted.revision, operation);
      const refuseSize = (used: number) => {
        if (used > DATASET_BATCH_REQUEST_BYTES)
          throw new AppBackendLimitError(
            appBackendLimit("Collection batch request", DATASET_BATCH_REQUEST_BYTES, used, "bytes"),
          );
      };
      refuseSize(raw.requestBytes ?? 0);
      if (!Array.isArray(raw.rows) || !raw.rows.length)
        throw new DatasetHostError("invalid", "Send at least one row.");
      if (raw.rows.length > DATASET_BATCH_ROWS)
        throw new AppBackendLimitError(
          appBackendLimit("Collection batch", DATASET_BATCH_ROWS, raw.rows.length, "rows"),
        );
      // Check every row before any runs, so a malformed request changes nothing.
      const keys = new Set<string>();
      let bytes = 0;
      const parsed = raw.rows.map((row) => {
        if ("undoOf" in raw || "undoOf" in row)
          throw new DatasetHostError("invalid", "Undo one edit at a time.");
        const idempotencyKey = text(row.idempotencyKey, 128);
        if (keys.size === keys.add(idempotencyKey).size)
          throw new DatasetHostError("invalid", "Give each row its own idempotencyKey.");
        let input: JsonValue;
        try {
          input = parseAppBackendJson(
            row.input,
            operation.profile === "bulk"
              ? APP_BACKEND_BULK_LIMITS.inputBytes
              : APP_BACKEND_INPUT_BYTES,
            operation.profile,
          );
        } catch (error) {
          if (error instanceof AppBackendLimitError) throw error;
          throw new DatasetHostError("invalid", "Invalid operation input.");
        }
        const payload = JSON.stringify([raw.revisionSha256, operationId, input]);
        refuseSize((bytes += Buffer.byteLength(JSON.stringify({ input, idempotencyKey }))));
        return { input, idempotencyKey, payloadSha256: hash(payload) };
      });
      const { source } = pinnedOperationRules(key, permitted, resolvedRevision, operation);
      const authorize = () => {
        const current = permissions(context, key, through);
        current.authority.authorizeOperation?.(key.datasetId, operationId);
        if (
          current.token !== permitted.token ||
          !current.operations.some((candidate) => candidate.operationId === operationId)
        )
          denied();
      };
      authorize();
      const rows = parsed.map((row) => {
        if (!options.operationResources) return row;
        try {
          const resources = synchronous(() =>
            options.operationResources!(context, {
              ...key,
              authority,
              operation,
              input: row.input,
            }),
          );
          return { ...row, ...resources };
        } catch (failure) {
          // Such as too many files in one record. The other rows still run.
          return { ...row, failure };
        }
      });
      // When no row could run, the request itself is at fault.
      const [first] = rows;
      if (first && "failure" in first && rows.every((row) => "failure" in row)) throw first.failure;
      const committedBy = actor(authority),
        started = performance.now(),
        recordTrace = traces.start(key);
      let batch: DatasetBatchResult;
      try {
        batch = await options.supervisor.invokeMany({
          scope: key,
          tables: permitted.revision.definition.tables.map((table) => table.sqlName),
          ...(source === undefined ? {} : { source }),
          operation: operation.name,
          profile: operation.profile,
          caller: authority.caller,
          callerKey: hash(JSON.stringify([authority.principalKey, through])),
          rows,
          signal: raw.signal,
          authorize,
          ...(authority.beforeCommit ? { beforeCommit: authority.beforeCommit } : {}),
          recordCommit: (commit) =>
            automations.recordCommit({
              ...commit,
              approved: permitted.revision,
              actor: committedBy,
            }),
          refuseInput: (value) =>
            contractRefusal(contracted, "input", value, authority.caller.kind),
          refuseResult: (result) => refusedDatasetResult(contracted, result, authority.caller),
        });
      } catch (error) {
        recordTrace(traceFailure(operation.name, authority.caller.kind, started, error));
        throw error;
      }
      recordTrace(
        "error" in batch
          ? traceFailure(operation.name, authority.caller.kind, started, batch.error)
          : traceSuccess(
              operation.name,
              authority.caller.kind,
              started,
              batch.revision,
              batch.metrics,
              batch.changesetBytes,
            ),
      );
      return { rows: batch.rows };
    },
    async invoke(context: Context, raw: InvokeDatasetInput): Promise<DatasetInvocationResult> {
      const key = scope(raw),
        through = access(raw.access),
        operationId = text(raw.operationId),
        idempotencyKey = text(raw.idempotencyKey, 128);
      const permitted = permissions(context, key, through);
      const resolvedRevision = resolveCompatibleDatasetRevision(db, key, raw, permitted.revision);
      const operation = permitted.operations.find(
        (operation) => operation.operationId === operationId,
      );
      if (!operation) denied();
      const proof = raw.historyUndo,
        undoOf = raw.undoOf === undefined ? undefined : text(raw.undoOf, 128);
      if (undoOf !== undefined) {
        if (proof !== undefined || undoOf === idempotencyKey || raw.approved !== undefined)
          throw new DatasetHostError("invalid", "Invalid Collection Undo request.");
        if (
          through.kind !== "data" ||
          permitted.authority.appId !== undefined ||
          permitted.authority.agent ||
          (permitted.authority.caller.kind !== "owner" &&
            permitted.authority.caller.kind !== "named") ||
          operation.kind !== "edit" ||
          !operation.reversible
        )
          denied();
      }
      if (
        proof !== undefined &&
        (through.kind !== "data" ||
          permitted.authority.caller.kind !== "owner" ||
          permitted.authority.agent)
      )
        denied();
      if (
        proof !== undefined &&
        (!proof ||
          !Number.isSafeInteger(proof.revision) ||
          proof.revision < 1 ||
          typeof proof.digest !== "string" ||
          !/^[a-f0-9]{64}$/.test(proof.digest))
      )
        throw new DatasetHostError("invalid", "Invalid Collection History edit.");
      const historyUndo = proof && { revision: proof.revision, digest: proof.digest };
      const undoRequest = undoOf === undefined ? historyUndo : { undoOf };
      const contracted = approvedOperation(permitted.revision, operation);
      const profile = operation.profile;
      if (
        profile === "bulk" &&
        (operation.access !== "owner" || permitted.authority.caller.kind !== "owner")
      )
        denied();
      const requestLimit =
        profile === "bulk" ? APP_BACKEND_BULK_LIMITS.requestBytes : APP_BACKEND_REQUEST_BYTES;
      if (raw.requestBytes !== undefined && raw.requestBytes > requestLimit)
        throw new AppBackendLimitError(
          appBackendLimit("Collection action request", requestLimit, raw.requestBytes, "bytes"),
        );
      let input: JsonValue;
      try {
        input = parseAppBackendJson(
          raw.input,
          profile === "bulk" ? APP_BACKEND_BULK_LIMITS.inputBytes : APP_BACKEND_INPUT_BYTES,
          profile,
        );
      } catch (error) {
        if (error instanceof AppBackendLimitError) throw error;
        throw new DatasetHostError("invalid", "Invalid operation input.");
      }
      // A receipt holds the call as it was sent, which is what a form keeps while it waits for an answer.
      const sent = input;
      const restricted = permitted.createFields?.find((entry) => entry.operationId === operationId);
      const named =
        permitted.fieldNames && !raw.byFieldId && runsDohcCode(key, permitted.revision, operation)
          ? nameAppDatasetCall(
              resolvedRevision.definition,
              permitted,
              operationId,
              input,
              permitted.authority.caller,
            )
          : undefined;
      if (named) {
        if ("refused" in named) throw new AppBackendRuntimeError(named.refused);
        input = named.input;
      }
      if (restricted) {
        if (
          !input ||
          typeof input !== "object" ||
          Array.isArray(input) ||
          Object.keys(input).length !== 1 ||
          !Object.hasOwn(input, "values") ||
          !input.values ||
          typeof input.values !== "object" ||
          Array.isArray(input.values) ||
          Object.keys(input.values).some((fieldId) => !restricted.fieldIds.includes(fieldId))
        ) {
          throw new DatasetHostError("not_authorized", "This form cannot submit those fields.");
        }
      }
      const generatedRead =
        operation.kind === "read" &&
        operation.readOnly &&
        hasGeneratedDatasetRevision(permitted.revision, generatedRevision);
      const { definition: pinnedDefinition, source: hostSource } = pinnedOperationRules(
        key,
        permitted,
        resolvedRevision,
        operation,
      );
      const callerKey = hash(JSON.stringify([permitted.authority.principalKey, through]));
      const authorize = () => {
        const current = permissions(context, key, through);
        current.authority.authorizeOperation?.(key.datasetId, operationId);
        if (
          current.token !== permitted.token ||
          !current.operations.some((candidate) => candidate.operationId === operationId)
        )
          denied();
        try {
          assertDatasetAttemptNotCancelled(db, key, callerKey, idempotencyKey);
        } catch (error) {
          throw new DatasetHostError(
            "conflict",
            error instanceof Error ? error.message : "This submission was cancelled.",
          );
        }
      };
      // Names the list's state at a revision: its history, the rules in force, this caller's access and this read.
      const stateToken = (at: number) => {
        const cursor = journal.cursorAt({ scope: key, revision: at, authorize });
        return cursor
          ? {
              cursor,
              token: hash(
                JSON.stringify([
                  cursor,
                  permitted.token,
                  callerKey,
                  raw.revisionSha256,
                  operationId,
                ]),
              ),
            }
          : null;
      };
      authorize();
      const resources = options.operationResources
        ? synchronous(() =>
            options.operationResources!(context, {
              ...key,
              authority: permitted.authority,
              operation,
              input,
            }),
          )
        : {};
      const committedBy = actor(permitted.authority);
      const approvedLinkRead =
        (permitted.authority.caller.kind === "link" ||
          permitted.authority.caller.kind === "named") &&
        permitted.linkReads?.some((read) => read.operationId === operationId);
      const table = permitted.revision.definition.tables.find(
        (table) => table.tableId === operation.tableId,
      )!;
      if (approvedLinkRead) {
        if (!hasGeneratedDatasetRevision(permitted.revision, generatedRevision)) denied();
        if (hash(artifacts(key).operationSource) !== permitted.revision.operationsSha256) denied();
        journal.head(key, authorize);
      }
      const started = performance.now();
      const recordTrace = traces.start(key);
      let response: DatasetInvocationResult;
      const gridEdit = (originalKey: string) => {
        let receipt;
        try {
          receipt = journal.receiptOperation({
            scope: key,
            callerKey,
            idempotencyKey: originalKey,
            authorize,
          });
        } catch (error) {
          if (error instanceof JournalError && error.code === "corrupt") return null;
          throw error;
        }
        if (
          !receipt ||
          receipt.operation !== operation.name ||
          receipt.approvedRevisionHash !== resolvedRevision.revisionSha256
        )
          return null;
        // An owner's agent uses the owner's principal key. Check who actually made the edit.
        const author = stmt(
          `SELECT json_extract(actor,'$.kind') AS kind FROM dohc_dataset_revision_actors
           WHERE workspace_id=? AND dataset_id=? AND revision=?
             AND json_valid(actor) AND json_type(actor,'$.appId') IS NULL`,
        ).get(key.workspaceId, key.datasetId, receipt.revision);
        return author?.kind === permitted.authority.caller.kind ? receipt : null;
      };
      // The supervisor checks receipts first. A retry of a committed Undo must still get its answer.
      const checkUndo = (
        value: JsonValue,
        snapshot: Readonly<DatasetCursor>,
      ): AppOperationRefusal | null => {
        if (!undoRequest) return null;
        const original = "undoOf" in undoRequest ? gridEdit(undoRequest.undoOf) : undoRequest;
        const undo =
          original &&
          currentEdits(
            key,
            permitted.revision,
            new Set([original.revision]),
            authorize,
            snapshot.digest,
          )?.get(original.revision);
        if (
          original &&
          undo &&
          undo.eventDigest === original.digest &&
          undo.operationId === operationId &&
          undo.revision === resolvedRevision.revision &&
          undo.revisionSha256 === resolvedRevision.revisionSha256 &&
          isDeepStrictEqual(value, {
            id: undo.recordId,
            expectedVersion: undo.expectedVersion,
            values: Object.fromEntries(undo.fields.map((field) => [field.fieldId, field.value])),
          })
        )
          return null;
        return {
          code: "stale_record",
          message: historyUndo
            ? "This record changed or its history could not be verified. Refresh History before undoing an edit."
            : "This record changed or its history could not be verified. Refresh the table before editing it.",
        };
      };
      try {
        const run = (page: JsonValue, source = hostSource) =>
          options.supervisor.invoke({
            scope: key,
            tables: approvedLinkRead
              ? [table.sqlName]
              : permitted.revision.definition.tables.map((table) => table.sqlName),
            restrictTables: approvedLinkRead || undefined,
            ...(source === undefined ? {} : { source }),
            operation: operation.name,
            profile,
            caller: approvedLinkRead
              ? { ...permitted.authority.caller, approvedRead: operationId }
              : permitted.authority.caller,
            callerKey,
            input: page,
            idempotencyKey,
            payloadSha256: hash(
              JSON.stringify([
                raw.revisionSha256,
                operationId,
                sent,
                ...(undoRequest ? [undoRequest] : []),
              ]),
            ),
            readOnly: operation.readOnly,
            includeSnapshot:
              raw.includeSnapshot &&
              through.kind === "data" &&
              permitted.authority.caller.kind === "owner" &&
              !permitted.authority.agent &&
              operation.kind === "read" &&
              (generatedRead || runsDohcCode(key, permitted.revision, operation)),
            files: resources.files,
            accountAndAttach: resources.accountAndAttach,
            signal: raw.signal,
            authorize,
            ...(permitted.authority.beforeCommit
              ? { beforeCommit: permitted.authority.beforeCommit }
              : {}),
            recordCommit: (commit) =>
              automations.recordCommit({
                ...commit,
                approved: permitted.revision,
                actor: committedBy,
              }),
            refuseInput: (value, snapshot) =>
              contractRefusal(contracted, "input", value, permitted.authority.caller.kind) ??
              checkUndo(value, snapshot),
            refuseResult: (result) =>
              refusedDatasetResult(
                contracted,
                result,
                permitted.authority.caller,
                raw.approved === true,
              ),
          });
        let page = input;
        const list = generatedRead ? listPage(input) : null;
        if (!list) response = await run(input);
        else {
          let longSource: string | undefined;
          // Only a table dohc generated sorts the way the page around the app does. A row rule hides whose rows changed.
          const tracked =
            raw.changes !== undefined &&
            (list.input.after ?? null) === null &&
            operation.rowFilter === undefined &&
            // The changed rows are named through SQLite's own json_each, which a table of that name hides.
            !permitted.revision.definition.tables.some(
              ({ sqlName }) => sqlName.toLowerCase() === "json_each",
            ) &&
            generatedSchema(key, permitted.revision);
          // The rows changed since the state the caller holds, or undefined when only a whole read can tell.
          const changedRows = async (): Promise<
            { answer: DatasetInvocationResult; ids: Array<string | number> } | undefined
          > => {
            const [since, token] = raw.changes!.split(".");
            const state = token === undefined ? null : stateToken(Number(since));
            if (!state || state.token !== token) return;
            const changed = new Map<string | number, boolean>();
            let read = state.cursor;
            for (let tries = 0; tries < 2; tries++) {
              const head = collectChanged(key, read, table.sqlName, changed, authorize);
              if (!head) return;
              read = head;
              const { after: _after, ...rest } = list.input;
              page = { ...rest, limit: APP_BACKEND_LONG_PAGE_ROWS, ids: [...changed.keys()] };
              let answer: DatasetInvocationResult;
              try {
                answer = await run(
                  page,
                  (longSource ??= longPageDatasetOperations(pinnedDefinition)),
                );
              } catch (error) {
                if (!overLimit(error)) throw error;
                return;
              }
              // A record added since then was never in the caller's list, so one already gone again stays unsaid.
              if (answer.revision <= read.revision)
                return { answer, ids: [...changed].flatMap(([id, held]) => (held ? [id] : [])) };
            }
          };
          // Answers fewer rows, with a cursor for the rest, while the rows asked for hold too much.
          const upTo = async (limit: number): Promise<DatasetInvocationResult> => {
            for (;;) {
              page = { ...list.input, limit };
              try {
                return await run(
                  page,
                  (longSource ??= longPageDatasetOperations(pinnedDefinition)),
                );
              } catch (error) {
                if (!tooLong(error) || limit === 1) throw error;
                limit = Math.floor(limit / 2);
              }
            }
          };
          const changes = tracked ? await changedRows() : undefined;
          let long: DatasetInvocationResult | undefined;
          if (!changes && raw.pageRows !== undefined && raw.pageRows > list.limit)
            try {
              const answer = await upTo(raw.pageRows);
              if (canFollow(list.input, answer.result, profile)) long = answer;
            } catch (error) {
              if (!overLimit(error)) throw error;
            }
          // A long page that cannot run, or whose cursor is too large to send back, gives way to the app's own.
          if (changes) response = changes.answer;
          else if (long) response = long;
          else
            try {
              page = input;
              response = await run(input);
            } catch (error) {
              if (!tooLong(error)) throw error;
              response = await upTo(Math.max(1, Math.floor(list.limit / 2)));
            }
          const state = tracked ? stateToken(response.revision) : null;
          if (state)
            response = {
              ...response,
              changes: { token: state.token, ...(changes ? { ids: changes.ids } : {}) },
            };
        }
        // A write was checked before it was saved, and one sent again answers what it saved then.
        const refused =
          operation.readOnly &&
          refusedDatasetResult(contracted, response.result, permitted.authority.caller);
        if (refused) throw new AppBackendRuntimeError(refused);
        if (approvedLinkRead)
          response = {
            ...response,
            result: validateDatasetReadResult(
              response.result,
              page,
              permitted.revision.definition,
              operation,
            ),
          };
      } catch (error) {
        recordTrace(traceFailure(operation.name, permitted.authority.caller.kind, started, error));
        if (named && isAppBackendRuntimeError(error))
          throw new AppBackendRuntimeError(named.refusal(error.refusal));
        throw error;
      }
      const { metrics, changesetBytes, ...publicResponse } = response;
      recordTrace(
        traceSuccess(
          operation.name,
          permitted.authority.caller.kind,
          started,
          response.revision,
          metrics,
          changesetBytes ?? 0,
        ),
      );
      if (approvedLinkRead) authorize();
      return named
        ? { ...publicResponse, result: named.result(publicResponse.result) }
        : publicResponse;
    },
    async querySql(
      context: Context,
      raw: DatasetScope & {
        sql: string;
        params?: PersistentSqlParam[];
        explain?: boolean;
        limit?: number;
        signal?: AbortSignal;
      },
    ): Promise<PersistentSqlResult> {
      const key = scope(raw);
      if (!options.supervisor.querySql)
        throw new DatasetHostError("invalid", "Read-only SQL inspection is unavailable.");
      const { authorize: owns } = captureOwner(context, key);
      live(key);
      const approved = revision(key);
      const authorize = () => {
        raw.signal?.throwIfAborted();
        live(key);
        owns();
      };
      authorize();
      const result = await options.supervisor.querySql({
        scope: key,
        tables: approved.definition.tables.map((table) => table.sqlName),
        sql: raw.sql,
        params: raw.params,
        explain: raw.explain,
        maxRows: raw.limit,
        signal: raw.signal,
        authorize,
      });
      authorize();
      return result;
    },
    trace(
      context: Context,
      raw: DatasetScope & { limit?: number },
    ): { entries: DatasetTraceEntry[]; limit: number } {
      const key = scope(raw);
      owner(context, key);
      revision(key);
      const limit = raw.limit ?? 50;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > DATASET_TRACE_CAPACITY)
        throw new DatasetHostError(
          "invalid",
          `Choose a trace limit from 1 to ${DATASET_TRACE_CAPACITY}.`,
        );
      return { entries: traces.list(key, limit), limit };
    },
    /** Resolve a protected resource only while the operation's data revision and grants still hold. */
    async readOperation<T>(
      context: Context,
      raw: InvokeDatasetInput,
      read: (result: JsonValue, revision: number) => T,
    ): Promise<T> {
      if (read.constructor.name === "AsyncFunction")
        throw new DatasetHostError("invalid", "Protected file reads must be synchronous.");
      const key = scope(raw),
        through = access(raw.access),
        permitted = permissions(context, key, through);
      const operation = permitted.operations.find(
        (operation) => operation.operationId === raw.operationId,
      );
      if (!operation?.readOnly)
        throw new DatasetHostError(
          "invalid",
          "Choose a Collection action that only reads to open this file.",
        );
      const result = await host.invoke(context, { ...raw, byFieldId: true });
      return transaction(() => {
        const check = () => {
          raw.signal?.throwIfAborted();
          const current = permissions(context, key, through);
          if (current.token !== permitted.token) denied();
          const head = db
            .prepare(
              "SELECT revision,approved_revision_hash,active FROM dohc_dataset_journals WHERE workspace_id=? AND dataset_id=?",
            )
            .get(key.workspaceId, key.datasetId);
          if (
            !head ||
            head.active !== 1 ||
            head.revision !== result.revision ||
            head.approved_revision_hash !== permitted.revision.revisionSha256
          )
            throw new DatasetHostError(
              "conflict",
              "The Collection changed before dohc opened this file. Try again.",
            );
        };
        check();
        const value = synchronous(() => read(result.result, result.revision));
        check();
        return value;
      });
    },
  };
  return Object.assign(host, { retireScope });
}
