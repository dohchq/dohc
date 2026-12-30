import { sha256Hex } from "@dohc/workspace-core/hash";
import type { LocalDatasetHistoryInput } from "./localDatasetHistory";
import { abortable } from "../window/browserSessionControl";
import { createLocalDatasetHistoryReader } from "./localDatasetHistoryReader";
import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdtemp,
  open as openFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import type { AutomationPressActor, VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { decodeDatasetSource } from "./datasetSourceCapture";
import { isShareablePath } from "@dohc/security-contract/share-selector";
import {
  APP_BACKEND_UPLOAD_BYTES,
  parseAppBackendUploadMeta,
  parseAppBackendFile,
} from "@dohc/security-contract/app-backend";
import {
  parseDatasetDefinition,
  parseDatasetRevision,
  type DatasetDefinition,
  type DatasetRevision,
} from "@dohc/security-contract/dataset";
import type {
  DatasetAutomationClaim,
  DatasetAutomationSubscription,
  DatasetPressed,
  DatasetPressInput,
} from "@dohc/app-backend-runtime/dataset-automation-claims";
import {
  describeDatasetRevision,
  operationSourceToApprove,
} from "@dohc/security-contract/dataset-artifacts";
import {
  resolveCompatibleDatasetRevision,
  createDatasetHost,
  DatasetHostError,
  type DatasetHostOptions,
  type InvokeDatasetInput,
  type PersistentSqlParam,
} from "@dohc/app-backend-runtime/dataset-host";
import {
  createDatasetJournal,
  JournalError,
  preparedStatement,
  type JournalDb,
} from "@dohc/app-backend-runtime/journal";
import { createRecoveryInstaller } from "@dohc/app-backend-runtime/recovery-install";
import { createDatasetReplica } from "@dohc/app-backend-runtime/replica";
import { sqliteFilePath } from "@dohc/app-backend-runtime/sqlite-path";
import {
  createDatasetSupervisor,
  type DatasetInvocationResult,
  type DatasetSupervisorOptions,
} from "@dohc/app-backend-runtime/supervisor";
import {
  initializeAppDatabase,
  type AppBackendRuntimeOptions,
  type JsonValue,
} from "@dohc/app-backend-runtime";
import type { compileDatasetOperations } from "@dohc/app-backend-runtime/dataset-compiler";
import {
  parseAppPublicationCandidate,
  type AppPublicationCandidate,
} from "@dohc/security-contract/app-publication";
import { APP_PUBLICATION_LIMITS } from "./ownerAppPublication";
import { createLocalAppStore, type LocalAppStore } from "./localAppStore";
import type { LocalAppExternal } from "./localAppExternal";
import { createLocalApps, routeLocalApps } from "./localApps";
import { createWorkSummaryStore } from "./workSummaryStore";
import { createLocalPreviewStore } from "./localPreviewStore";
import {
  createServerDatasetApps,
  type ServerCollectionsTransport,
  type ServerOwnerDatasetCopy,
} from "./serverDatasetApps";
import {
  createLocalDatasetApps,
  datasetCapabilitiesOf,
  localDatasetAppId,
  localDatasetAppStorage,
  type DatasetAppKind,
  type LocalDatasetAppContext,
} from "./localDatasetApps";
import {
  createLocalCollectionApps,
  localCollectionAppStorage,
  type LocalCollectionEngine,
} from "./localCollectionApps";
import { createLocalUnconnectedApps, localUnconnectedAppStorage } from "./localUnconnectedApps";
import type { MomentWriteAuthor } from "@dohc/workspace-contracts/engine";
import { createDatasetAttempts } from "@dohc/app-backend-runtime/dataset-attempts";
import {
  DATASET_FILE_ID,
  createDatasetBlobStore,
  moveInlineDatasetFiles,
  operationFiles,
  stageDatasetFile,
  type StagedDatasetFiles,
  type StagingLimits,
} from "@dohc/app-backend-runtime/dataset-blobs";
import { createLocalDatasetRecovery } from "./localDatasetRecovery";
import { createLocalDatasetTransfers, type DatasetTransferTarget } from "./localDatasetTransfer";
import {
  localDatasetFolder,
  OLD_STORE_PATH,
  readLocalDatasetExports,
  STORE_FILE,
  STORE_PATH,
  type LocalDatasetFolder,
} from "./localDatasetFolders";
import {
  currentLocalStateOpen,
  retryAfterLocalStateOpen,
  LocalStateUnavailableError,
  readOwnedLocalState,
  type LocalStateWorkspace,
} from "./workspaceLocalState";
import { renameWithRetry, syncAndClose } from "../atomicReplaceFile";
import {
  admitCollectionsStore,
  CollectionsRefusalError,
  createHoldingCheck,
  holderWork,
  recordCollectionsStore,
  type CollectionsAdmission,
  type CollectionsHolderCheck,
} from "./collectionsHolder";
import { hasGeneratedDatasetOperations } from "@dohc/security-contract/dataset-operations";
import { DatasetPermissionsPage } from "@dohc/cli/dataset";
import {
  advanceIntakeLocalBinding,
  assertIntakeSuccessor,
  createIntakeStore,
  INTAKE_LIMITS,
  INTAKE_TABLE,
  intakeAppId,
  intakeChangeHint,
  intakeColumns,
  intakeInput,
  intakeLocalCompatibilityRefusal,
  intakeOperationId,
  intakePrincipal,
  intakeRetryKey,
  parseIntakeRecord,
  type IntakeFieldValue,
  type IntakeRecord,
} from "./localIntakes";

/**
 * How many of a home's Collections keep a running worker. Using more than this in turn restarts workers, so it covers
 * a canvas of twelve lists. In Electron on Windows each worker holds about 92 MiB, so it stops after 30 idle seconds,
 * except the few that `keepWarmWorker` keeps longer.
 */
const COLLECTION_WORKERS = 12;

type SourceAdapter = Pick<VersionedLiveAdapter, "captureSourceMetadata" | "hydrateCapturedSources">;
type OwnerContext = { readonly owner: true };
/**
 * One automation run's authority on this computer's datasets: the automation
 * caller, which the host holds to the owner's approved operations and which
 * operation code sees as an automation, not the owner. Only main creates
 * one, through the host, and the host object never leaves main. `depth` is
 * the chain depth its writes declare, one more than the claim that started
 * the run. `person` is who its writes are made for: the person whose change
 * started it, or null for nobody.
 */
export interface LocalDatasetAutomationContext {
  readonly automationId: string;
  readonly claimId: string;
  readonly depth: number;
  readonly person: string | null;
  readonly authorizeOperation?: (datasetId: string, operationId: string) => void;
}
/**
 * The owner's agent, as main derives it for one invocation: the owner's
 * authority, attributed to the agent at its run's chain depth, 0 outside a
 * chain. `agentId` names an agent you run; a run dohc dispatched leaves it
 * out. Attribution never grants access.
 */
export interface LocalDatasetAgent {
  readonly depth: number;
  readonly agentId?: string;
  readonly approvalAgent?: import("@dohc/security-contract/approval-provenance").ApprovalAgent;
}
type AgentContext = { readonly agent: LocalDatasetAgent };
/** One delivery of a published link's accepted response, sealed by the host. */
type IntakeContext = { readonly intake: string; readonly assertCurrent: () => void };
type LocalContext =
  | OwnerContext
  | LocalDatasetAppContext
  | LocalDatasetAutomationContext
  | AgentContext
  | IntakeContext;
type Resources = Pick<
  DatasetHostOptions<LocalContext>,
  "operationResources" | "accountCreation" | "accountMigration" | "accountCheckpointStage"
>;
export interface LocalDatasetHostOptions {
  workspaceId: string;
  workspaceRoot: string;
  /**
   * Whether this installation keeps the workspace's Collections, read
   * before the store is opened or created and again before each piece of work.
   */
  holder: CollectionsHolderCheck;
  /** The attachment whose engine open prepares `.dohc/local`, where the store, workers and exports live. */
  attachmentId?: symbol;
  /**
   * Puts a file in the system trash, where a person can recover it. The
   * holder trashes a store it moved into `.dohc/local`. Without it, the old
   * store stays where it was.
   */
  trashItem?(path: string): Promise<void>;
  /** The main process checks that this workspace session still belongs to the caller. */
  assertCurrent?(): void;
  datasetPath?(datasetId: string, signal: AbortSignal): Promise<string | null>;
  runtime?: AppBackendRuntimeOptions;
  persistentRuntime?: DatasetSupervisorOptions["runtime"];
  /** Keeps a few idle workers past 30 seconds, counted across every open home. See createWarmWorkers. */
  keepWarmWorker?: DatasetSupervisorOptions["keepWarm"];
  /** Electron supplies its installed, supervised compiler. Node tests may use the direct compiler. */
  compile?(source: string, path: string, signal: AbortSignal): Promise<string>;
  /**
   * Bytes this computer keeps for the workspace's Collections: records, history,
   * files and app artifacts. Each Collection's own size limit (`capacityBytes`)
   * is a ceiling, not a reservation, so it does not count until records fill it.
   */
  maxStoredBytes?: number;
  capacityBytes?: number;
  /** File associations must use this database and transaction, never a later write. */
  resources?(storage: { db: JournalDb; transaction: <T>(run: () => T) => T }): Resources;
  /**
   * The agent run active in this workspace attachment now, or null. Main
   * derives it, and throws when the attachment is no longer current. A local
   * app's invocation reads it once at its start and writes as that run's
   * agent, whoever clicked.
   */
  agentRun?(): LocalDatasetAgent | null;
  /**
   * The person on this computer: the account, or this installation's id when
   * signed out. The owner's, the agent's and a local app's commits are made
   * for them. Never the dataset owner key, which only authorizes.
   */
  localPersonId(): string;
  /**
   * A commit made automation claims, and `failed` when it made any failed, as
   * a chain stop does. A hint for the executor, which also drains and
   * reports failures at open.
   */
  onAutomationClaims?(failed: boolean): void;
  /** A dataset's approved rules or lifecycle changed, or it `moved` to a server, so the executor re-indexes. */
  onDatasetsChanged?(change?: { moved: true }): void;
  onAppsChanged?(): void;
  /** A write to a Collection's records committed here, from any app, page, CLI, or agent. */
  onRecordsCommitted?(datasetId: string): void;
  /**
   * The workspace's server while it holds the workspace's Collections, which
   * runs the apps approved here over them. Null while this computer keeps them.
   */
  collectionsServer?(): ServerCollectionsTransport | null;
  ownerCopy?(): ServerOwnerDatasetCopy | null;
  /** Sends an approved app's declared outside call. Without it, apps can't make any. */
  external?: LocalAppExternal;
  /**
   * A Collection was made here although the workspace syncs now, as one made
   * just as it starts syncing is. It needs a send to the server.
   */
  keptAfterSyncStarted?(): void;
  /** This attachment's workspace engine for document Collection apps. Throws while it is unavailable. */
  collectionEngine?(): LocalCollectionEngine;
  /** Who a local Collection app's response is made by. See localCollectionAuthor. */
  collectionAuthor?(activated: boolean): Promise<MomentWriteAuthor>;
}
export interface LocalDatasetPreparation {
  preparationId: string;
  revision: DatasetRevision;
  sourceDigest: string;
}
export interface LocalDatasetInvocation {
  datasetId: string;
  revision: number;
  revisionSha256: string;
  operationId: string;
  input: JsonValue;
  idempotencyKey: string;
  undoOf?: InvokeDatasetInput["undoOf"];
  historyUndo?: InvokeDatasetInput["historyUndo"];
  signal?: AbortSignal;
  /**
   * Set by main when the owner's agent invokes, so its commit names the
   * agent and the claims it makes carry the run's chain on.
   */
  agent?: LocalDatasetAgent;
  /** Set by main when a person said yes to this call in dohc's window. */
  approved?: true;
}
/** The same operation on many records, each with its own retry key. */
export interface LocalDatasetBatch extends Omit<
  LocalDatasetInvocation,
  "input" | "idempotencyKey" | "approved" | "historyUndo" | "undoOf"
> {
  rows: Pick<LocalDatasetInvocation, "input" | "idempotencyKey">[];
}
export type LocalDatasetUpload = {
  datasetId: string;
  revision: number;
  revisionSha256: string;
  idempotencyKey: string;
  name: string;
  contentType: string;
  bytes: Uint8Array;
  signal?: AbortSignal;
};
export interface LocalDatasetFileRequest {
  datasetId: string;
  revision: number;
  revisionSha256: string;
  fileId: string;
  signal?: AbortSignal;
}

const artifactBytes = 256 * 1024;
/** Storage words: whole kilobytes (rounded up) under a megabyte, else megabytes to one decimal place, both binary. */
const storageSize = (bytes: number) =>
  bytes < 1024 * 1024
    ? `${Math.ceil(bytes / 1024)} KB`
    : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
const datasetAuthorityAgent = (agent: LocalDatasetAgent) =>
  agent.agentId === undefined
    ? { depth: agent.depth }
    : { depth: agent.depth, agentId: agent.agentId };

/** Owner-only local data authority. Apps do not receive this object or its storage paths. */
export async function createLocalDatasetHost(options: LocalDatasetHostOptions) {
  if (
    typeof options.workspaceId !== "string" ||
    !options.workspaceId ||
    options.workspaceId.includes("\0") ||
    Buffer.byteLength(options.workspaceId) > 256
  )
    throw new Error("Invalid workspace identity.");
  const maxStoredBytes = options.maxStoredBytes ?? 1024 * 1024 * 1024;
  if (!Number.isSafeInteger(maxStoredBytes) || maxStoredBytes < 4096)
    throw new Error("Invalid Collection storage limit.");
  if (process.versions.electron && !options.compile)
    throw new Error("Electron must configure the installed Collection compiler.");
  const compile =
    options.compile ??
    (async (source: string, path: string, signal: AbortSignal) => {
      const modulePath = pathToFileURL(
        createRequire(import.meta.url).resolve("@dohc/app-backend-runtime/dataset-compiler"),
      ).href;
      const compiler = (await import(/* @vite-ignore */ modulePath)) as {
        compileDatasetOperations: typeof compileDatasetOperations;
      };
      return compiler.compileDatasetOperations(source, path, { signal });
    });
  const root = await realpath(options.workspaceRoot);
  const localState = {
    workspaceId: options.workspaceId,
    rootPath: options.workspaceRoot,
    attachmentId: options.attachmentId,
  };
  const { db, path } = await holderWork(options.workspaceId, () =>
    openHeldStore(root, localState, options.holder, options.trashItem),
  );
  const historyReader = createLocalDatasetHistoryReader(path, options.workspaceId);
  const holding = createHoldingCheck(root, options.workspaceId, options.holder, () =>
    storeIdOf(db),
  );
  // Set once the record names another computer or store: every use after refuses too.
  let refusal: CollectionsRefusalError | null = null;
  let closed = false,
    closePromise: Promise<void> | undefined,
    transactionSequence = 0;
  const lifetime = new AbortController(),
    active = new Set<Promise<unknown>>();
  const owner: OwnerContext = { owner: true };
  const workspaceId = options.workspaceId;
  // Owner retries must retain their identity when a fenced local dataset moves to the relay.
  // The workspace owns this identity, so it does not depend on a device or account session.
  const ownerId = sha256Hex(JSON.stringify(["dohc-dataset-owner-v1", workspaceId]));
  // Each automation's retries keep their own identity, derived from the workspace like the owner's.
  const automationKey = (automationId: string) =>
    sha256Hex(JSON.stringify(["dohc-dataset-automation-v1", workspaceId, automationId]));
  const automationContexts = new WeakSet<LocalDatasetAutomationContext>();
  const agentContexts = new WeakSet<AgentContext>();
  const intakeContexts = new WeakSet<IntakeContext>();
  const pending = new Map<
    string,
    {
      preparation: LocalDatasetPreparation;
      schemaSql: string;
      operationSource: string;
      expires: number;
    }
  >();
  function assertCurrent() {
    if (closed) throw new Error("This Collection session ended. Reopen the workspace.");
    assertHeld();
    options.assertCurrent?.();
  }
  // Every admission and every write checks the record first, app requests too.
  function assertHeld() {
    if (refusal) throw refusal;
    try {
      holding();
    } catch (error) {
      if (error instanceof CollectionsRefusalError) refusal = error;
      throw error;
    }
  }
  function signal(input?: AbortSignal) {
    assertCurrent();
    return input ? AbortSignal.any([input, lifetime.signal]) : lifetime.signal;
  }
  function transaction<T>(work: () => T): T {
    assertCurrent();
    return commitHeld(work);
  }
  // A read takes no write lock and has nothing to roll back, so it checks the record only first.
  // The journal refuses a read that writes.
  function readTransaction<T>(work: () => T): T {
    assertCurrent();
    if (db.isTransaction) return work();
    db.exec("BEGIN");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  /**
   * Every write to the store, its schema too, runs through here: through
   * `transaction`, or directly where it must skip the session check, so
   * admitted Collection creates still record their outcomes while the host
   * closes. Only the claims and the move, in openHeldStore, and
   * adoptLocalDatasetStore write outside it, before the record names the
   * store or before the host opens it, and the read-only
   * History thread reads through its own connection. The record check runs
   * before the work and again after it: a record that changed while the
   * work ran rolls the work back, savepoint or transaction.
   */
  function commit<T>(work: () => T): T {
    assertHeld();
    return commitHeld(work);
  }
  function commitHeld<T>(work: () => T): T {
    const nested = db.isTransaction,
      savepoint = `local_dataset_${++transactionSequence}`;
    db.exec(nested ? `SAVEPOINT ${savepoint}` : "BEGIN IMMEDIATE");
    try {
      const result = work();
      assertHeld();
      db.exec(nested ? `RELEASE ${savepoint}` : "COMMIT");
      return result;
    } catch (error) {
      db.exec(nested ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : "ROLLBACK");
      throw error;
    }
  }
  // A restore writes to this computer, where a syncing workspace's Collections no longer live.
  function assertRestoresHere() {
    if (options.collectionsServer?.())
      throw new Error("Restore this Collection in a workspace that does not sync.");
  }
  async function tracked<T>(work: () => Promise<T>): Promise<T> {
    assertCurrent();
    const result = work();
    active.add(result);
    try {
      return await result;
    } finally {
      active.delete(result);
    }
  }
  let appStore: LocalAppStore | undefined;
  /** Charges a Dataset's usage, or with null the ledger of apps outside a Dataset: Collection apps and apps that reach no workspace data. */
  function charge(datasetId: string | null, bytes: number) {
    if (!Number.isSafeInteger(bytes)) throw new Error("Invalid Collection storage allocation.");
    const update = db.prepare(
      "UPDATE local_dataset_budget SET bytes=bytes+? WHERE singleton=1 AND bytes+?>=0 AND bytes+?<=?",
    );
    // What is in use before any eviction: a refusal rolls the evictions back.
    let used: number | undefined;
    while (update.run(bytes, bytes, bytes, maxStoredBytes).changes !== 1) {
      used ??= Number(
        db.prepare("SELECT bytes FROM local_dataset_budget WHERE singleton=1").get()!.bytes,
      );
      if (bytes <= 0 || !appStore?.evictOldestHistory()) {
        throw new Error(
          `Collection storage is full: this change needs ${storageSize(bytes)}, and ${storageSize(used)} of the ${storageSize(maxStoredBytes)} limit is in use. Delete an unused Collection permanently to release storage. Exporting alone does not release storage.`,
        );
      }
    }
    if (datasetId === null) {
      db.prepare("UPDATE local_collection_app_usage SET bytes=bytes+? WHERE singleton=1").run(
        bytes,
      );
      return;
    }
    db.prepare("INSERT OR IGNORE INTO local_dataset_usage VALUES(?,0)").run(datasetId);
    db.prepare("UPDATE local_dataset_usage SET bytes=bytes+? WHERE dataset_id=?").run(
      bytes,
      datasetId,
    );
  }
  /** The owner's or one app's view of a Collection's files. */
  function staged(datasetId: string, principal: string): StagedDatasetFiles {
    const keyOf = (retryKey: string) =>
      JSON.stringify([workspaceId, datasetId, principal, retryKey]);
    return {
      get(fileId) {
        const row = db
          .prepare(
            "SELECT metadata,key,attached_revision,expires_at_ms FROM local_dataset_files WHERE workspace_id=? AND dataset_id=? AND file_id=?",
          )
          .get(workspaceId, datasetId, fileId);
        return (
          row && {
            file: parseAppBackendFile(JSON.parse(String(row.metadata))),
            own: JSON.parse(String(row.key))[2] === principal,
            attached: row.attached_revision !== null,
            expiresAtMs: Number(row.expires_at_ms),
          }
        );
      },
      attach(fileId, revision, now) {
        const changed = db
          .prepare(
            "UPDATE local_dataset_files SET attached_revision=coalesce(attached_revision,?) WHERE workspace_id=? AND dataset_id=? AND file_id=? AND (attached_revision IS NOT NULL OR expires_at_ms>?)",
          )
          .run(revision, workspaceId, datasetId, fileId, now);
        return changed.changes === 1;
      },
      removeExpired(now, limit) {
        const stale = db
          .prepare(
            "SELECT file_id, metadata, storage_bytes FROM local_dataset_files WHERE workspace_id=? AND dataset_id=? AND attached_revision IS NULL AND expires_at_ms<=? ORDER BY json_extract(key,'$[2]')=? DESC LIMIT ?",
          )
          .all(workspaceId, datasetId, now, principal, limit);
        return stale.map((row) => {
          db.prepare(
            "DELETE FROM local_dataset_files WHERE workspace_id=? AND dataset_id=? AND file_id=? AND attached_revision IS NULL",
          ).run(workspaceId, datasetId, String(row.file_id));
          charge(datasetId, -Number(row.storage_bytes));
          return parseAppBackendFile(JSON.parse(String(row.metadata))).sha256;
        });
      },
      find(retryKey) {
        const row = db
          .prepare(
            "SELECT metadata FROM local_dataset_files WHERE workspace_id=? AND dataset_id=? AND key=?",
          )
          .get(workspaceId, datasetId, keyOf(retryKey));
        return row && parseAppBackendFile(JSON.parse(String(row.metadata)));
      },
      pending(now) {
        const row = db
          .prepare(
            "SELECT count(*) AS count, coalesce(sum(json_extract(metadata,'$.byteLength')),0) AS bytes FROM local_dataset_files WHERE workspace_id=? AND dataset_id=? AND attached_revision IS NULL AND expires_at_ms>? AND json_extract(key,'$[2]')=?",
          )
          .get(workspaceId, datasetId, now, principal)!;
        return { count: Number(row.count), bytes: Number(row.bytes) };
      },
      insert(file, retryKey, now, expiresAtMs) {
        const key = keyOf(retryKey),
          metadata = JSON.stringify(file),
          storageBytes =
            file.byteLength + Buffer.byteLength(metadata) + Buffer.byteLength(key) + 384;
        db.prepare("INSERT INTO local_dataset_files VALUES(?,?,?,?,?,?,?,NULL,?)").run(
          workspaceId,
          datasetId,
          file.fileId,
          key,
          metadata,
          now,
          expiresAtMs,
          storageBytes,
        );
        charge(datasetId, storageBytes);
      },
    };
  }
  const stagingLimits: StagingLimits = {
    refuse: (reason) =>
      new Error(
        reason === "retryKeyReused"
          ? "This retry key was already used for another upload."
          : "Attach or wait for existing uploads before uploading more files.",
      ),
  };
  let supervisor: Awaited<ReturnType<typeof createDatasetSupervisor>> | undefined;
  async function closeStore(...before: Array<() => Promise<unknown>>) {
    // Keep closing in order even if a staged recovery file is busy.
    let failure: { error: unknown } | undefined;
    const steps: Array<() => Promise<unknown> | void> = [
      ...before,
      () => historyReader.close(),
      () => supervisor?.close(),
      () => db.close(),
    ];
    for (const close of steps) {
      try {
        const closing = close();
        if (closing) await closing;
      } catch (error) {
        failure ??= { error };
      }
    }
    if (failure) throw failure.error;
  }
  try {
    db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0;",
    );
    transaction(() => {
      db.exec(`CREATE TABLE IF NOT EXISTS local_dataset_identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1),workspace_id TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS local_dataset_budget(singleton INTEGER PRIMARY KEY CHECK(singleton=1),bytes INTEGER NOT NULL CHECK(bytes>=0)) STRICT;
      CREATE TABLE IF NOT EXISTS local_dataset_usage(dataset_id TEXT PRIMARY KEY,bytes INTEGER NOT NULL CHECK(bytes>=0)) STRICT;
      CREATE TABLE IF NOT EXISTS local_collection_app_usage(singleton INTEGER PRIMARY KEY CHECK(singleton=1),bytes INTEGER NOT NULL CHECK(bytes>=0)) STRICT;
      CREATE TABLE IF NOT EXISTS local_dataset_files(
        workspace_id TEXT NOT NULL,dataset_id TEXT NOT NULL,file_id TEXT NOT NULL,key TEXT NOT NULL,
        metadata TEXT NOT NULL,created_at_ms INTEGER NOT NULL,expires_at_ms INTEGER NOT NULL,
        attached_revision INTEGER,storage_bytes INTEGER NOT NULL CHECK(storage_bytes>0),
        PRIMARY KEY(workspace_id,dataset_id,file_id),UNIQUE(workspace_id,dataset_id,key)) STRICT;
      CREATE TABLE IF NOT EXISTS local_dataset_recovery_files(import_id TEXT NOT NULL,workspace_id TEXT NOT NULL,dataset_id TEXT NOT NULL,file_id TEXT NOT NULL,key TEXT NOT NULL,metadata TEXT NOT NULL,created_at_ms INTEGER NOT NULL,expires_at_ms INTEGER NOT NULL,attached_revision INTEGER NOT NULL,storage_bytes INTEGER NOT NULL,PRIMARY KEY(import_id,file_id)) STRICT;
      ${INTAKE_TABLE};`);
      db.prepare("INSERT OR IGNORE INTO local_dataset_identity VALUES(1,?)").run(workspaceId);
      if (
        db.prepare("SELECT workspace_id FROM local_dataset_identity WHERE singleton=1").get()!
          .workspace_id !== workspaceId
      )
        throw new Error("This Collection store belongs to another workspace.");
      db.prepare("INSERT OR IGNORE INTO local_dataset_budget VALUES(1,0)").run();
      db.prepare("INSERT OR IGNORE INTO local_collection_app_usage VALUES(1,0)").run();
      // Collection app storage is outside Dataset usage, so a build without it refuses the store.
      const budget = Number(
        db.prepare("SELECT bytes FROM local_dataset_budget WHERE singleton=1").get()!.bytes,
      );
      const tracked = Number(
        db
          .prepare(
            "SELECT coalesce(sum(bytes),0)+(SELECT bytes FROM local_collection_app_usage) AS bytes FROM local_dataset_usage",
          )
          .get()!.bytes,
      );
      if (budget !== tracked)
        throw new Error(
          "This development Collection store predates per-Collection storage accounting. Export it with the previous build before resetting the store.",
        );
    });
    // Collection file bytes, beside the store that names them.
    const fileRefsStmt =
      db.prepare(`SELECT 1 FROM local_dataset_files WHERE workspace_id=? AND json_extract(metadata,'$.sha256')=?
      UNION ALL SELECT 1 FROM local_dataset_recovery_files WHERE workspace_id=? AND json_extract(metadata,'$.sha256')=? LIMIT 1`);
    const blobs = createDatasetBlobStore({
      root: await localDatasetFolder(localState, "blobs"),
      referenced: (id, sha256) => fileRefsStmt.get(id, sha256, id, sha256) !== undefined,
      workspaces: () => [workspaceId],
      busy: () => db.isTransaction,
    });
    for (const table of ["local_dataset_files", "local_dataset_recovery_files"])
      await moveInlineDatasetFiles(db, table, blobs, (work) => transaction(work), workspaceId);
    // Build sha256 expression indexes after inline content migration drops legacy columns.
    transaction(() => {
      db.exec(`CREATE INDEX IF NOT EXISTS local_dataset_files_sha256 ON local_dataset_files(workspace_id,json_extract(metadata,'$.sha256'));
      CREATE INDEX IF NOT EXISTS local_dataset_recovery_files_sha256 ON local_dataset_recovery_files(workspace_id,json_extract(metadata,'$.sha256'));`);
    });
    const hasDatasetFilesStmt = db.prepare(
      "SELECT 1 FROM local_dataset_files WHERE workspace_id=? AND dataset_id=? LIMIT 1",
    );
    const intakes = createIntakeStore(db, workspaceId);
    const intakesFor = (datasetId: string) =>
      intakes.list().filter((entry) => entry.local.datasetId === datasetId);
    function changeRefusal(
      datasetId: string,
      nextRevision?: DatasetRevision,
      nextSchemaSql?: string,
    ) {
      const linked = intakesFor(datasetId);
      if (!linked.length) return null;
      if (nextRevision && nextSchemaSql !== undefined) {
        for (const record of linked) {
          const refusal = intakeLocalCompatibilityRefusal(record, nextRevision, nextSchemaSql);
          if (refusal) return refusal;
        }
        return null;
      }
      return intakeChangeHint(linked[0]!);
    }
    function assertCanChange(
      datasetId: string,
      nextRevision?: DatasetRevision,
      nextSchemaSql?: string,
    ) {
      const refusal = changeRefusal(datasetId, nextRevision, nextSchemaSql);
      if (refusal)
        throw new JournalError(
          "conflict",
          nextRevision ? refusal : `${refusal} If this list is archived, restore it first.`,
        );
    }
    const changeListeners = new Set<(datasetId: string | null) => void>();
    const serverRevisions = new Map<string, number>();
    const notifyChange = (datasetId: string | null, revision?: number) => {
      if (closed) return;
      if (datasetId !== null && revision !== undefined)
        serverRevisions.set(datasetId, Math.max(serverRevisions.get(datasetId) ?? 0, revision));
      for (const listener of [...changeListeners])
        try {
          listener(datasetId);
        } catch {}
    };
    const subscribeDatasets = (datasetIds: readonly string[], onWake: () => void) => {
      const wanted = new Set(datasetIds);
      const listener = (id: string | null) => {
        if (id === null || wanted.has(id)) onWake();
      };
      changeListeners.add(listener);
      return () => changeListeners.delete(listener);
    };
    const localDatasetRevision = (datasetId: string) =>
      Number(
        (
          db
            .prepare(
              "SELECT revision FROM dohc_dataset_journals WHERE workspace_id=? AND dataset_id=? AND active=1",
            )
            .get(workspaceId, datasetId) as { revision: number } | undefined
        )?.revision ?? 0,
      );
    const rawJournal = createDatasetJournal({ db, transaction, readTransaction });
    // Stores from earlier builds counted each Collection's size ceiling as used
    // (128 MB by default), so seven Collections filled the limit. Give it back once.
    transaction(() => {
      db.exec(
        "CREATE TABLE IF NOT EXISTS local_dataset_ledger_version(singleton INTEGER PRIMARY KEY CHECK(singleton=1),version INTEGER NOT NULL) STRICT",
      );
      if (db.prepare("SELECT 1 FROM local_dataset_ledger_version WHERE version>=1").get()) return;
      const reserved = db
        .prepare(
          "SELECT u.dataset_id,min(u.bytes,j.capacity_bytes) AS bytes FROM local_dataset_usage u JOIN dohc_dataset_journals j ON j.workspace_id=? AND j.dataset_id=u.dataset_id",
        )
        .all(workspaceId);
      for (const row of reserved) {
        const bytes = Number(row.bytes);
        db.prepare("UPDATE local_dataset_usage SET bytes=bytes-? WHERE dataset_id=?").run(
          bytes,
          row.dataset_id,
        );
        db.prepare("UPDATE local_dataset_budget SET bytes=bytes-? WHERE singleton=1").run(bytes);
      }
      db.prepare("INSERT OR REPLACE INTO local_dataset_ledger_version VALUES(1,1)").run();
    });
    const journal: typeof rawJournal = {
      ...rawJournal,
      transitionCheckpoint(input) {
        // An accepted submission can still be on the server. Allow non-breaking
        // schema edits and atomically advance each linked intake's local binding
        // inside the migration transaction; refuse only breaking changes.
        const linked = intakesFor(input.expected.datasetId);
        if (linked.length) {
          const next = parseDatasetRevision(JSON.parse(input.definitionJson));
          assertCanChange(input.expected.datasetId, next, input.schemaSql);
          return rawJournal.transitionCheckpoint({
            ...input,
            account(allocation) {
              input.account?.(allocation);
              for (const record of linked) {
                const updated = advanceIntakeLocalBinding(record, next);
                charge(null, intakes.put(updated));
                const appId = intakeAppId(record.deploymentId);
                const existingBinding = db
                  .prepare(
                    "SELECT binding_json FROM dohc_dataset_bindings WHERE workspace_id=? AND dataset_id=? AND app_id=?",
                  )
                  .get(workspaceId, input.expected.datasetId, appId) as
                  | { binding_json: string }
                  | undefined;
                if (existingBinding) {
                  const nextBindingJson = JSON.stringify(updated.local);
                  charge(
                    input.expected.datasetId,
                    Buffer.byteLength(nextBindingJson, "utf8") -
                      Buffer.byteLength(existingBinding.binding_json, "utf8"),
                  );
                  db.prepare(
                    "UPDATE dohc_dataset_bindings SET binding_json=? WHERE workspace_id=? AND dataset_id=? AND app_id=?",
                  ).run(nextBindingJson, workspaceId, input.expected.datasetId, appId);
                }
              }
            },
          });
        }
        return rawJournal.transitionCheckpoint(input);
      },
      commitOperation(input) {
        const result = rawJournal.commitOperation(input);
        if (result.kind === "committed") {
          notifyChange(result.event.cursor.datasetId, result.event.cursor.revision);
          if (!closed) options.onRecordsCommitted?.(result.event.cursor.datasetId);
        }
        return result;
      },
      commitDrafts(drafts, authorize) {
        const result = rawJournal.commitDrafts(drafts, authorize);
        if (result.saved) {
          const { datasetId, revision } = drafts[result.saved - 1]!.event.cursor;
          notifyChange(datasetId, revision);
          if (!closed) options.onRecordsCommitted?.(datasetId);
        }
        return result;
      },
    };
    const attempts = createDatasetAttempts({
      db,
      transaction,
      account: (scope, bytes) => charge(scope.datasetId, bytes),
    });
    // Workers and exports are this computer's, in `.dohc/local`, beside the
    // store. The engine's open prepared it before the store opened, but a
    // close or a rebind can end that open later. Anything that needs a
    // worker or a staged file then waits for an open already under way,
    // never starts one, and refuses if the folder still isn't ready.
    const folderOnce = (folder: LocalDatasetFolder) => folderOnceOpened(localState, folder);
    const resources: Resources | undefined = options.resources?.({ db, transaction });
    createRecoveryInstaller({ db, transaction, journal });
    // While the host opens, it takes the worker folder only if it is ready, so opening never waits again.
    supervisor = await createDatasetSupervisor({
      journal,
      directory: () =>
        supervisor ? folderOnce("workers") : localDatasetFolder(localState, "workers"),
      runtime: options.persistentRuntime,
      maxWorkers: COLLECTION_WORKERS,
      keepWarm: options.keepWarmWorker,
      reopenWaitCapMs: 60_000,
      onMaintenanceError(scope) {
        console.warn("dataset_materialization_deferred", scope);
      },
      maintenanceStorage: {
        authorize() {
          if (!db.isOpen) throw new Error("Collection storage is closed.");
        },
        account(allocation) {
          charge(allocation.scope.datasetId, allocation.bytes);
          return resources?.accountCheckpointStage?.(owner, allocation);
        },
      },
      // Holding the worker folder makes this the only dohc staging work here.
      async startup() {
        let stageCursor: string | undefined;
        do {
          stageCursor = journal.reclaimCheckpointStages({
            after: stageCursor,
            authorize: assertCurrent,
            retain: (stage) =>
              Boolean(
                db
                  .prepare("SELECT 1 FROM dohc_dataset_import_checkpoints WHERE stage_id=?")
                  .get(stage.stageId),
              ),
            account(allocation) {
              charge(allocation.scope.datasetId, allocation.bytes);
              return resources?.accountCheckpointStage?.(owner, allocation);
            },
          }).after;
          if (stageCursor) await new Promise<void>((resolve) => setImmediate(resolve));
        } while (stageCursor);
        // Only while opening: once the host serves, an upload may be between write and commit.
        if (!supervisor) await blobs.sweep();
      },
    });
    let apps: ReturnType<typeof createLocalDatasetApps>;
    let previews: { datasets: ReturnType<typeof createLocalDatasetApps> };
    let onServer: { close(): Promise<void> };
    const existingAppStore = () => {
      if (!appStore) throw new Error("Local app store is not ready.");
      return appStore;
    };
    let localApps: ReturnType<typeof createLocalApps>;
    const exportDirectory = () => folderOnce("exports");
    let copying: Promise<unknown> | undefined;
    // Removes the records that a copy left there when dohc stopped, before the first one here.
    const copyDirectory = async () => {
      const directory = await exportDirectory();
      await (copying ??= (async () => {
        for (const name of await readdir(directory))
          if (name.startsWith("records-"))
            await rm(join(directory, name), { recursive: true, force: true }).catch(
              () => undefined,
            );
      })().catch(() => undefined));
      return realpath(await mkdtemp(join(directory, "records-")));
    };
    const host = createDatasetHost<LocalContext>({
      db,
      transaction,
      readTransaction,
      journal,
      supervisor,
      runtime: options.runtime,
      persistentRuntime: options.persistentRuntime,
      wakeAutomations: (_scope, failed) => {
        if (!closed) options.onAutomationClaims?.(failed);
      },
      recovery: {
        directory: exportDirectory,
        limits: { maxTotalBytes: maxStoredBytes },
        install: {
          allowOwnerRecoveryClaim: true,
          account(_context, allocation) {
            charge(allocation.datasetId, allocation.bytes - allocation.capacityDeltaBytes);
          },
          installAttachment: async (_context, input) => {
            const { revision, ...raw } = input.file,
              file = parseAppBackendFile(raw);
            async function* checked() {
              for await (const chunk of input.stream) {
                assertCurrent();
                yield chunk;
              }
            }
            const blob = await blobs.write(workspaceId, checked(), {
              maxBytes: file.byteLength,
              contentType: file.contentType,
              expected: file,
            });
            const now = Date.now(),
              metadata = JSON.stringify(file),
              key = JSON.stringify([workspaceId, input.datasetId, "recovery", file.fileId]);
            const retained =
              file.byteLength + Buffer.byteLength(metadata) + Buffer.byteLength(key) + 384;
            try {
              transaction(() => {
                charge(input.datasetId, retained);
                db.prepare(
                  "INSERT INTO local_dataset_recovery_files VALUES(?,?,?,?,?,?,?,?,?,?)",
                ).run(
                  input.importId,
                  workspaceId,
                  input.datasetId,
                  file.fileId,
                  key,
                  metadata,
                  now,
                  now + 86_400_000,
                  revision,
                  retained,
                );
              });
            } finally {
              blob.release();
            }
          },
          commitAttachments(_context, input) {
            db.prepare(
              "INSERT INTO local_dataset_files SELECT workspace_id,dataset_id,file_id,key,metadata,created_at_ms,expires_at_ms,attached_revision,storage_bytes FROM local_dataset_recovery_files WHERE import_id=? AND workspace_id=? AND dataset_id=?",
            ).run(input.importId, workspaceId, input.datasetId);
            db.prepare(
              "DELETE FROM local_dataset_recovery_files WHERE import_id=? AND workspace_id=? AND dataset_id=?",
            ).run(input.importId, workspaceId, input.datasetId);
          },
          async discardAttachments(_context, input) {
            const removed = db
              .prepare(
                "SELECT metadata FROM local_dataset_recovery_files WHERE import_id=? AND workspace_id=? AND dataset_id=?",
              )
              .all(input.importId, workspaceId, input.datasetId)
              .map((row) => parseAppBackendFile(JSON.parse(String(row.metadata))).sha256);
            transaction(() => {
              const row = db
                .prepare(
                  "SELECT coalesce(sum(storage_bytes),0) bytes FROM local_dataset_recovery_files WHERE import_id=? AND workspace_id=? AND dataset_id=?",
                )
                .get(input.importId, workspaceId, input.datasetId)!;
              charge(input.datasetId, -Number(row.bytes));
              db.prepare(
                "DELETE FROM local_dataset_recovery_files WHERE import_id=? AND workspace_id=? AND dataset_id=?",
              ).run(input.importId, workspaceId, input.datasetId);
            });
            blobs.unlinkUnreferenced(workspaceId, removed);
          },
        },
        captureAttachments(_context, key, cursor) {
          return db
            .prepare(
              "SELECT metadata,attached_revision FROM local_dataset_files WHERE workspace_id=? AND dataset_id=? AND attached_revision IS NOT NULL AND attached_revision<=? ORDER BY file_id",
            )
            .all(key.workspaceId, key.datasetId, cursor.revision)
            .map((row) => ({
              ...parseAppBackendFile(JSON.parse(String(row.metadata))),
              revision: Number(row.attached_revision),
            }));
        },
        async *openAttachment(_context, key, file) {
          assertCurrent();
          const row = db
            .prepare(
              "SELECT metadata FROM local_dataset_files WHERE workspace_id=? AND dataset_id=? AND file_id=? AND attached_revision IS NOT NULL",
            )
            .get(key.workspaceId, key.datasetId, file.fileId);
          if (!row) throw Error("This Collection file is unavailable.");
          for await (const chunk of blobs.open(
            key.workspaceId,
            parseAppBackendFile(JSON.parse(String(row.metadata))),
          )) {
            assertCurrent();
            yield chunk;
          }
        },
      },
      resolveAuthority(context, request) {
        assertCurrent();
        const automation = automationContexts.has(context as LocalDatasetAutomationContext)
          ? (context as LocalDatasetAutomationContext)
          : null;
        const agent = agentContexts.has(context as AgentContext) ? (context as AgentContext) : null;
        if (intakeContexts.has(context as IntakeContext)) {
          // A link's visitor with only the link's create, never the owner. Read again for every check, commit too.
          const { intake, assertCurrent: current } = context as IntakeContext;
          current();
          const record = intakes.get(intake),
            appId = intakeAppId(intake);
          if (
            !record ||
            request.workspaceId !== workspaceId ||
            request.datasetId !== record.local.datasetId ||
            request.access.kind !== "app" ||
            request.access.appId !== appId
          )
            throw new Error("This link's responses cannot reach this list.");
          const operationId = intakeOperationId(record);
          return {
            caller: { kind: "link", principalId: intake, grantId: intake },
            principalKey: intakePrincipal(workspaceId, intake),
            appId,
            authorityToken: `intake:${intake}:${operationId}`,
            operationCeiling: { operationIds: [operationId] },
            authorizeOperation(datasetId, requested) {
              if (datasetId !== record.local.datasetId || requested !== operationId)
                throw new Error("This link's responses cannot reach this list.");
            },
          };
        }
        if (context !== owner && automation === null && agent === null)
          return (previews.datasets.owns(context) ? previews.datasets : apps).resolveAuthority(
            context as LocalDatasetAppContext,
            request,
          );
        if (request.workspaceId !== workspaceId || request.access.kind !== "data")
          throw new Error("Collection access is not permitted.");
        if (agent !== null)
          return {
            caller: { kind: "owner", userId: ownerId },
            principalKey: ownerId,
            agent: datasetAuthorityAgent(agent.agent),
            person: options.localPersonId(),
          };
        if (automation === null)
          return {
            caller: { kind: "owner", userId: ownerId },
            principalKey: ownerId,
            person: options.localPersonId(),
          };
        return {
          caller: { kind: "automation", automationId: automation.automationId },
          principalKey: automationKey(automation.automationId),
          chainDepth: automation.depth,
          parentClaimId: automation.claimId,
          authorizeOperation: automation.authorizeOperation,
          ...(automation.person === null ? {} : { person: automation.person }),
        };
      },
      async compileOperations(source, sourcePath) {
        const compiled = await compile(source, sourcePath, lifetime.signal);
        assertCurrent();
        lifetime.signal.throwIfAborted();
        return compiled;
      },
      // The runtime counts each Collection's size ceiling as used. This computer
      // counts the bytes it keeps, so a new Collection costs only its records and rules.
      accountCreation(context, allocation) {
        charge(allocation.datasetId, allocation.bytes - allocation.capacityBytes);
        return resources?.accountCreation?.(context, allocation);
      },
      accountMetadata(_context, allocation) {
        charge(allocation.datasetId, allocation.bytes);
      },
      accountAutomations(allocation) {
        charge(allocation.datasetId, allocation.bytes);
      },
      accountMigration(context, allocation) {
        charge(allocation.datasetId, allocation.bytes - allocation.capacityDeltaBytes);
        return resources?.accountMigration?.(context, allocation);
      },
      accountCheckpointStage(context, allocation) {
        charge(allocation.scope.datasetId, allocation.bytes);
        return resources?.accountCheckpointStage?.(context, allocation);
      },
      deleteResources(_context, key) {
        assertCanChange(key.datasetId);
        const affectedMultiIds: string[] = [];
        const multiRows = db
          .prepare(
            "SELECT publication_id, candidate, storage_bytes FROM local_dataset_apps WHERE dataset_id = ''",
          )
          .all() as Array<{
          publication_id: string;
          candidate: string;
          storage_bytes: number;
        }>;
        for (const row of multiRows) {
          const bound = Boolean(
            db
              .prepare(
                "SELECT 1 FROM dohc_dataset_bindings WHERE workspace_id=? AND dataset_id=? AND app_id=?",
              )
              .get(workspaceId, key.datasetId, row.publication_id),
          );
          let referenced = false;
          if (!bound) {
            try {
              const candidate = parseAppPublicationCandidate(
                JSON.parse(row.candidate),
                APP_PUBLICATION_LIMITS,
              );
              referenced = candidate.capabilities.some(
                (capability) =>
                  capability.kind === "dataset" && capability.datasetId === key.datasetId,
              );
            } catch {
              referenced = false;
            }
          }
          if (!bound && !referenced) continue;
          affectedMultiIds.push(row.publication_id);
          const siblingBindings = db
            .prepare(
              "SELECT dataset_id, binding_json FROM dohc_dataset_bindings WHERE workspace_id=? AND app_id=? AND dataset_id<>?",
            )
            .all(workspaceId, row.publication_id, key.datasetId) as Array<{
            dataset_id: string;
            binding_json: string;
          }>;
          for (const sibling of siblingBindings) {
            const previousBytes =
              Buffer.byteLength(sibling.binding_json) + Buffer.byteLength(row.publication_id) + 256;
            db.prepare(
              "DELETE FROM dohc_dataset_bindings WHERE workspace_id=? AND dataset_id=? AND app_id=?",
            ).run(workspaceId, sibling.dataset_id, row.publication_id);
            if (
              db
                .prepare("SELECT 1 FROM local_dataset_usage WHERE dataset_id=?")
                .get(sibling.dataset_id)
            ) {
              charge(sibling.dataset_id, -previousBytes);
            }
          }
          charge(null, -Number(row.storage_bytes));
        }
        existingAppStore().deletePublications("dataset", affectedMultiIds);
        const bytes = db
          .prepare("SELECT bytes FROM local_dataset_usage WHERE dataset_id=?")
          .get(key.datasetId);
        if (!bytes) throw new Error("Collection storage accounting is missing.");
        charge(key.datasetId, -Number(bytes.bytes));
        db.prepare("DELETE FROM local_dataset_usage WHERE dataset_id=?").run(key.datasetId);
        for (const table of ["local_dataset_files", "local_dataset_recovery_files"])
          db.prepare(`DELETE FROM ${table} WHERE workspace_id=? AND dataset_id=?`).run(
            workspaceId,
            key.datasetId,
          );
        // Their bytes go once this transaction ends, unless another Collection's row names them.
        setImmediate(() =>
          blobs.collect(workspaceId).catch((error: unknown) => {
            console.warn("dataset_blob_collect_deferred", (error as Error).message);
          }),
        );
        existingAppStore().deleteResources("dataset", key.datasetId);
      },
      operationResources(context, request) {
        const extra = resources?.operationResources?.(context, request);
        const attachable =
          hasDatasetFilesStmt.get(workspaceId, request.datasetId) !== undefined
            ? operationFiles(
                staged(request.datasetId, request.authority.principalKey),
                request.authority,
                request.input,
                () => Date.now(),
                (_reason, message) => new Error(message),
              )
            : null;
        return {
          files: [...(extra?.files ?? []), ...(attachable?.files ?? [])],
          accountAndAttach(allocation) {
            // The journal already owns the transaction containing this callback.
            if (attachable) attachable.attach(allocation.revision, allocation.attachedFileIds);
            else if (allocation.attachedFileIds.length > 0)
              throw new Error("This Collection file is unavailable.");
            charge(request.datasetId, allocation.bytes);
            return extra?.accountAndAttach?.(allocation);
          },
        };
      },
    });
    function readFileBytes(input: LocalDatasetFileRequest, attachedOnly: boolean) {
      signal(input.signal).throwIfAborted();
      if (typeof input.fileId !== "string" || !DATASET_FILE_ID.test(input.fileId))
        throw new Error("Invalid Collection file.");
      const row = db
        .prepare(
          "SELECT metadata,expires_at_ms,attached_revision FROM local_dataset_files WHERE workspace_id=? AND dataset_id=? AND file_id=?",
        )
        .get(workspaceId, input.datasetId, input.fileId) as
        | {
            metadata: string;
            expires_at_ms: number;
            attached_revision: number | null;
          }
        | undefined;
      if (
        !row ||
        (row.attached_revision === null && (attachedOnly || row.expires_at_ms <= Date.now()))
      )
        throw new Error("This Collection file is unavailable.");
      const file = parseAppBackendFile(JSON.parse(row.metadata));
      return { file, bytes: blobs.open(workspaceId, file) };
    }
    // The file opens inside the transaction and is read after it.
    async function collected(opened: ReturnType<typeof readFileBytes>) {
      const parts: Uint8Array[] = [];
      for await (const part of opened.bytes) parts.push(part);
      const bytes = Buffer.concat(parts);
      return {
        file: opened.file,
        bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length),
      };
    }
    const exclusiveDatasets = new Map<string, symbol>();
    const activeDatasetOperations = new Map<string, Set<Promise<unknown>>>();
    const assertDatasetWritable = (datasetId: string, token?: symbol) => {
      const holder = exclusiveDatasets.get(datasetId);
      if (holder !== undefined && holder !== token)
        throw new JournalError("conflict", "This Collection is being updated. Try again.");
    };
    const trackDatasetOperation = <T>(
      datasetId: string,
      work: () => Promise<T>,
      token?: symbol,
    ): Promise<T> => {
      assertDatasetWritable(datasetId, token);
      if (token !== undefined) return Promise.resolve().then(work);
      let set = activeDatasetOperations.get(datasetId);
      if (!set) {
        set = new Set();
        activeDatasetOperations.set(datasetId, set);
      }
      const task = Promise.resolve().then(work);
      set.add(task);
      return task.finally(() => {
        set.delete(task);
        if (set.size === 0) activeDatasetOperations.delete(datasetId);
      });
    };
    const transfers = createLocalDatasetTransfers({
      db,
      journal,
      workspaceId,
      inExportDirectory: (read) => readLocalDatasetExports(options.workspaceRoot, read),
      limits: { maxTotalBytes: maxStoredBytes },
      transaction,
      assertCurrent,
      exportRecovery: (datasetId, abort) =>
        host.exportRecovery(owner, {
          workspaceId,
          datasetId,
          signal: abort,
          includeAttribution: false,
        }),
      fenced: () => moved(undefined),
    });
    async function prepare(input: {
      descriptorPath: string;
      adapter: SourceAdapter;
      signal?: AbortSignal;
    }): Promise<LocalDatasetPreparation> {
      return tracked(async () => {
        const abort = signal(input.signal);
        if (
          !isShareablePath(input.descriptorPath) ||
          (input.descriptorPath !== "dataset.json" &&
            !input.descriptorPath.endsWith("/dataset.json"))
        )
          throw new Error("Choose a Collection descriptor in this workspace.");
        for (const [key, value] of pending) if (value.expires < Date.now()) pending.delete(key);
        if (pending.size >= 8)
          throw new Error(
            "Too many Collections are waiting for approval. Finish or discard an approval.",
          );
        async function capture(paths: string[]) {
          assertCurrent();
          abort.throwIfAborted();
          const metadata = await input.adapter.captureSourceMetadata({
            workspaceId,
            versionId: "main",
            paths,
            bounds: { maxInputFiles: 3, maxInputBytes: artifactBytes * 3 },
            signal: abort,
          });
          assertCurrent();
          abort.throwIfAborted();
          const files = await input.adapter.hydrateCapturedSources(metadata, abort);
          assertCurrent();
          abort.throwIfAborted();
          if (
            metadata.workspaceId !== workspaceId ||
            files.length !== paths.length ||
            files.some(
              (file) =>
                !paths.includes(file.path) ||
                file.bytes.byteLength > artifactBytes ||
                sha256Hex(file.bytes) !== file.sha256,
            )
          )
            throw new Error("Collection source capture is invalid.");
          return { metadata, files };
        }
        const first = await capture([input.descriptorPath]);
        const definition = parseDatasetDefinition(
          JSON.parse(decodeDatasetSource(first.files[0]!.bytes)),
          {
            descriptorPath: input.descriptorPath,
          },
        );
        const paths = [input.descriptorPath, definition.schemaPath, definition.operationsPath];
        if (new Set(paths).size !== 3 || paths.some((path) => !isShareablePath(path)))
          throw new Error("Collection source paths must stay inside this workspace.");
        const captured = await capture(paths);
        const descriptor = captured.files.find((file) => file.path === input.descriptorPath);
        if (descriptor?.sha256 !== first.files[0]!.sha256)
          throw new Error("The Collection definition changed. Prepare it again.");
        const schemaSql = decodeDatasetSource(
          captured.files.find((file) => file.path === definition.schemaPath)!.bytes,
        );
        const { datasetId } = definition;
        const operationSource = operationSourceToApprove(
          {
            definition,
            schemaSql,
            operationSource: decodeDatasetSource(
              captured.files.find((file) => file.path === definition.operationsPath)!.bytes,
            ),
          },
          host.datasetIds(owner, { workspaceId }).includes(datasetId)
            ? host.approvedRevision(owner, { workspaceId, datasetId })
            : null,
        );
        const revision = describeDatasetRevision({
          definition,
          revision: 1,
          schemaSql,
          operationSource,
        });
        const preparation = {
          preparationId: randomUUID(),
          revision,
          sourceDigest: captured.metadata.sourceDigest,
        };
        pending.set(preparation.preparationId, {
          preparation: structuredClone(preparation),
          schemaSql,
          operationSource,
          expires: Date.now() + 10 * 60_000,
        });
        return preparation;
      });
    }
    function checkRevision(
      input: Pick<LocalDatasetInvocation, "datasetId" | "revision" | "revisionSha256">,
    ) {
      assertCurrent();
      const description = host.describe(owner, { workspaceId, datasetId: input.datasetId });
      resolveCompatibleDatasetRevision(db, { workspaceId, datasetId: input.datasetId }, input);
      return description;
    }
    function checkInvocation(input: LocalDatasetInvocation, readOnly?: boolean) {
      const description = checkRevision(input);
      if (
        readOnly !== undefined &&
        !description.operations.some(
          (operation) =>
            operation.operationId === input.operationId && operation.readOnly === readOnly,
        )
      )
        throw new Error("Choose an approved Collection action.");
    }
    function invoke(
      input: LocalDatasetInvocation,
      readOnly?: boolean,
    ): Promise<DatasetInvocationResult & { place: { kind: "here" } }> {
      return tracked(() =>
        trackDatasetOperation(input.datasetId, async () => {
          if (
            input.undoOf !== undefined &&
            (input.agent || input.approved || input.historyUndo || readOnly)
          )
            throw new Error("Only a person editing the Collection can undo an edit.");
          checkInvocation(input, readOnly);
          const context = input.agent === undefined ? owner : agentContext(input.agent);
          const result = await host.invoke(context, {
            workspaceId,
            datasetId: input.datasetId,
            revision: input.revision,
            revisionSha256: input.revisionSha256,
            operationId: input.operationId,
            input: input.input,
            idempotencyKey: input.idempotencyKey,
            undoOf: input.undoOf,
            historyUndo: input.historyUndo,
            includeSnapshot: true,
            ...(input.approved ? { approved: true as const } : {}),
            signal: signal(input.signal),
          });
          return { ...result, place: { kind: "here" as const } };
        }),
      );
    }
    function invokeMany(input: LocalDatasetBatch) {
      return tracked(() =>
        trackDatasetOperation(input.datasetId, async () => {
          checkRevision(input);
          const { rows } = await host.invokeMany(
            input.agent === undefined ? owner : agentContext(input.agent),
            {
              workspaceId,
              datasetId: input.datasetId,
              revision: input.revision,
              revisionSha256: input.revisionSha256,
              operationId: input.operationId,
              rows: input.rows,
              signal: signal(input.signal),
            },
          );
          return { rows, place: { kind: "here" as const } };
        }),
      );
    }
    function agentContext(agent: LocalDatasetAgent): AgentContext {
      const context = Object.freeze({ agent: Object.freeze(datasetAuthorityAgent(agent)) });
      agentContexts.add(context);
      return context;
    }
    const recovery = createLocalDatasetRecovery({
      workspaceId,
      maxBytes: maxStoredBytes + 2 * 1024 * 1024,
      signal: lifetime.signal,
      assertCurrent,
      prepare: (input) => host.prepareRecovery(owner, input),
      claim: (input) => host.claimRecovery(owner, input),
      async discardUnfinished(datasetId) {
        assertCurrent();
        const row = db
          .prepare(
            "SELECT import_id FROM dohc_dataset_imports WHERE workspace_id=? AND dataset_id=? AND phase NOT IN ('installed','claimed')",
          )
          .get(workspaceId, datasetId);
        if (row)
          await host.discardRecovery(owner, {
            workspaceId,
            datasetId,
            transferId: String(row.import_id),
          });
      },
    });
    const runApprove = (
      input: {
        preparationId: string;
        revisionSha256: string;
        approvalAgent?: import("@dohc/security-contract/approval-provenance").ApprovalAgent | null;
        signal?: AbortSignal;
      },
      token?: symbol,
    ) =>
      tracked(() => {
        const captured = pending.get(input.preparationId);
        if (
          !captured ||
          captured.expires < Date.now() ||
          captured.preparation.revision.revisionSha256 !== input.revisionSha256
        )
          throw new Error("This Collection approval expired or changed. Prepare it again.");
        return trackDatasetOperation(
          captured.preparation.revision.datasetId,
          async () => {
            const artifacts = {
              revision: captured.preparation.revision,
              schemaSql: captured.schemaSql,
              operationSource: captured.operationSource,
              approvalAgent: input.approvalAgent,
            };
            const server = options.collectionsServer?.();
            const approved = server
              ? await server.activate(artifacts, signal(input.signal))
              : await host.activate(owner, {
                  workspaceId,
                  ...artifacts,
                  capacityBytes: options.capacityBytes,
                  signal: signal(input.signal),
                });
            pending.delete(input.preparationId);
            if (!server && options.collectionsServer?.()) options.keptAfterSyncStarted?.();
            return changed(approved);
          },
          token,
        );
      });
    const runApproveMigrationCandidate = (
      input: Parameters<typeof host.approveMigration>[1],
      token?: symbol,
      beforeCommit?: () => void,
    ) => {
      assertCurrent();
      if (input.workspaceId !== workspaceId)
        throw new Error("This Collection belongs to another workspace.");
      return tracked(() =>
        trackDatasetOperation(
          input.datasetId,
          () =>
            host.approveMigration(owner, { ...input, signal: signal(input.signal) }, beforeCommit),
          token,
        ),
      ).then(changed);
    };
    // A link delivers only to a list this computer keeps, never one moving or moved to a server.
    const intakeHere = (datasetId: string) => {
      if (options.collectionsServer?.() || transfers.status(datasetId) !== null)
        throw new Error(
          "This list is on a server now, so a link published from this computer can't add to it.",
        );
    };
    // After a change to which rules a dataset runs, or whether it runs.
    const announce = (change?: { moved: true }) => {
      if (closed) return;
      options.onDatasetsChanged?.(change);
      notifyChange(null);
    };
    const changed = <T>(value: T): T => {
      announce();
      return value;
    };
    const moved = <T>(value: T): T => {
      announce({ moved: true });
      return value;
    };
    const local = {
      /**
       * Throws when this installation no longer keeps this store, as every
       * use after does, so a caller that reuses an open host can close it.
       */
      held(): void {
        assertCurrent();
      },
      /** Starts a Collection this workspace doesn't have from another copy's records. */
      startWithRecords(input: {
        revision: DatasetRevision;
        schemaSql: string;
        operationSource: string;
        records: Uint8Array;
        signal?: AbortSignal;
      }): Promise<DatasetRevision> {
        const { records, ...artifacts } = input;
        return tracked(async () =>
          changed(
            await host.activate(
              owner,
              {
                workspaceId,
                ...artifacts,
                capacityBytes: options.capacityBytes,
                signal: signal(input.signal),
              },
              records,
            ),
          ),
        );
      },
      /**
       * What startWithRecords needs to start this Collection elsewhere: its records
       * now, as one SQLite database, and the approved rules they were saved under.
       */
      copyRecords(input: { datasetId: string; signal?: AbortSignal }) {
        return tracked(() =>
          trackDatasetOperation(input.datasetId, async () => {
            const abort = signal(input.signal);
            const scope = { workspaceId, datasetId: input.datasetId };
            const { revision, schemaSql, operationSource } = host.approvedArtifacts(owner, scope);
            // The checkpoint and the changes after it, put together outside the store.
            const directory = await copyDirectory();
            try {
              const replica = await createDatasetReplica({
                directory,
                scope,
                ownerKey: "local",
                origin: "http://localhost",
                assertOwner: assertCurrent,
                runtime: options.persistentRuntime,
              });
              try {
                await replica.catchUp(
                  {
                    capture: async () => host.replicaCapture(owner, scope),
                    page: async ({ through, after, limit }) =>
                      host.replicaPage(owner, { ...scope, through, after, limit }),
                    blob: async ({ record, offset, length }) =>
                      host.replicaBlob(owner, { ...scope, record, offset, length }),
                  },
                  abort,
                );
                const copy = await replica.snapshot(abort);
                if (copy?.cursor.approvedRevisionHash !== revision.revisionSha256)
                  throw new Error("This Collection's rules changed. Try again.");
                return { revision, schemaSql, operationSource, records: copy.bytes };
              } finally {
                await replica.close();
              }
            } finally {
              await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
            }
          }),
        );
      },
      preflightCreate(input: {
        revision: DatasetRevision;
        schemaSql: string;
        operationSource: string;
        signal?: AbortSignal;
      }) {
        return tracked(async () => {
          const abort = signal(input.signal);
          await compile(input.operationSource, input.revision.definition.operationsPath, abort);
          assertCurrent();
          abort.throwIfAborted();
          await initializeAppDatabase(
            {
              schemaSql: input.schemaSql,
              tables: input.revision.definition.tables.map((table) => table.sqlName),
              journaled: true,
              signal: abort,
            },
            options.runtime,
          );
          assertCurrent();
        });
      },
      prepare,

      discard(preparationId: string) {
        assertCurrent();
        pending.delete(preparationId);
      },
      approve(input: Parameters<typeof runApprove>[0]) {
        return runApprove(input);
      },
      keptDatasetIds() {
        assertCurrent();
        return host.keptDatasetIds(owner, { workspaceId });
      },
      appHostKind(): "local" | "server" {
        assertCurrent();
        return options.collectionsServer?.() ? "server" : "local";
      },
      list(input: { after?: string; limit?: number; includeArchived?: boolean } = {}) {
        assertCurrent();
        return host.list(owner, { workspaceId, ...input });
      },
      describe(datasetId: string, input: { includeArchived?: boolean } = {}) {
        assertCurrent();
        return host.describe(owner, { workspaceId, datasetId, ...input });
      },
      lifecycle(input: { datasetId: string; after?: string; limit?: number }) {
        assertCurrent();
        return host.lifecycle(owner, { workspaceId, ...input });
      },
      archive(input: { datasetId: string }) {
        assertCurrent();
        assertDatasetWritable(input.datasetId);
        return changed(host.archiveDataset(owner, { workspaceId, datasetId: input.datasetId }));
      },
      restore(input: { datasetId: string }) {
        assertCurrent();
        assertDatasetWritable(input.datasetId);
        return changed(host.restoreDataset(owner, { workspaceId, datasetId: input.datasetId }));
      },
      deletePreview(input: { datasetId: string; after?: string; limit?: number }) {
        assertCurrent();
        return host.deletePreview(owner, { workspaceId, ...input });
      },
      deletionStatus(input: { datasetId: string }) {
        assertCurrent();
        return host.deletionStatus(owner, { workspaceId, ...input });
      },
      deleteDataset(input: {
        datasetId: string;
        expected: import("@dohc/app-backend-runtime/journal").DatasetCursor;
        reviewToken: string;
        acknowledge: true;
      }) {
        return tracked(() =>
          trackDatasetOperation(input.datasetId, () =>
            host.deleteDataset(owner, { workspaceId, ...input }),
          ),
        ).then(changed);
      },
      pendingAttempts(input: { datasetId: string; after?: number; limit?: number }) {
        assertCurrent();
        return host.pendingAttempts(owner, { workspaceId, ...input });
      },
      reconcileAttempt(input: { datasetId: string; reference: string; acknowledge: true }) {
        assertCurrent();
        return host.reconcileAttempt(owner, { workspaceId, ...input });
      },
      cancelAttempt(input: { datasetId: string; reference: string; acknowledge: true }) {
        assertCurrent();
        return host.cancelAttempt(owner, { workspaceId, ...input });
      },
      historyRevision(input: { datasetId: string; revisionSha256: string }) {
        assertCurrent();
        return host.historyRevision(owner, { workspaceId, ...input });
      },
      historyHeads(input: LocalDatasetHistoryInput = {}) {
        return tracked(async () => {
          const result = await historyReader.read(input);
          assertCurrent();
          return result;
        });
      },
      history(input: {
        datasetId: string;
        beforeRevision?: number;
        limit?: number;
        metadataOnly?: boolean;
        tables?: boolean;
        signal?: AbortSignal;
      }) {
        assertCurrent();
        return {
          ...host.history(owner, { workspaceId, ...input }),
          place: { kind: "here" as const },
        };
      },
      /** Labels for one owner History page. A saved version conveys no app authority. */
      historyAppRoots(datasetId: string, publicationIds: readonly string[]) {
        assertCurrent();
        const rows = preparedStatement(
          db,
          `WITH ids AS (SELECT value FROM json_each(?))
           SELECT p.publication_id AS publicationId, p.app_root AS appRoot, p.candidate
           FROM local_dataset_apps p JOIN local_app_roots r ON r.app_root=p.app_root
           WHERE p.publication_id IN (SELECT value FROM ids) AND p.active=1
             AND r.active_kind='dataset' AND r.active_publication_id=p.publication_id
             AND r.revision=p.authority_revision
           UNION ALL
           SELECT publication_id, app_root, candidate FROM local_app_history
           WHERE publication_id IN (SELECT value FROM ids) AND kind='dataset'`,
        ).all(JSON.stringify(publicationIds)) as Array<Record<keyof StoredApproval, string>>;
        const roots = new Map<string, string | null>();
        for (const { publicationId, appRoot, candidate: json } of rows) {
          // Keep a null match for inconsistent or ambiguous evidence, distinct from a share id.
          let verified: string | null = null;
          try {
            const candidate = parseAppPublicationCandidate(
              JSON.parse(json),
              APP_PUBLICATION_LIMITS,
            );
            if (
              !roots.has(publicationId) &&
              candidate.versionId === "main" &&
              candidate.appRoot === appRoot &&
              localDatasetAppId(workspaceId, candidate) === publicationId &&
              datasetCapabilitiesOf(candidate).some((cap) => cap.datasetId === datasetId)
            )
              verified = appRoot;
          } catch {
            // Other apps on this page may still have usable metadata.
          }
          roots.set(publicationId, verified);
        }
        return roots;
      },
      async permissions(input: { datasetId: string; after?: string; limit?: number }) {
        assertCurrent();
        return DatasetPermissionsPage.parse(
          host.permissions(owner, {
            workspaceId,
            datasetId: input.datasetId,
            after: input.after,
            limit: input.limit,
          }),
        );
      },
      approvedArtifacts(datasetId: string) {
        assertCurrent();
        return host.approvedArtifacts(owner, { workspaceId, datasetId });
      },
      async approvedRules(datasetId: string) {
        assertCurrent();
        return host.approvedArtifacts(owner, { workspaceId, datasetId });
      },
      prepareRecovery(input: Parameters<typeof recovery.prepare>[0]) {
        return tracked(async () => {
          assertRestoresHere();
          return recovery.prepare(input);
        });
      },
      claimRecovery(input: Parameters<typeof recovery.claim>[0]) {
        return tracked(() =>
          trackDatasetOperation(input.sourceCursor.datasetId, async () => {
            assertRestoresHere();
            return recovery.claim(input);
          }),
        ).then(changed);
      },
      discardRecovery(transferId: string) {
        return tracked(() => recovery.discard(transferId));
      },
      prepareMigrationCandidate(input: Parameters<typeof host.prepareMigration>[1]) {
        assertCurrent();
        if (input.workspaceId !== workspaceId)
          throw new Error("This Collection belongs to another workspace.");
        return tracked(() =>
          host.prepareMigration(owner, { ...input, signal: signal(input.signal) }),
        );
      },
      approveMigrationCandidate(input: Parameters<typeof host.approveMigration>[1]) {
        return runApproveMigrationCandidate(input);
      },
      migrationPreviewPage(input: Parameters<typeof host.migrationPreviewPage>[1]) {
        assertCurrent();
        if (input.workspaceId !== workspaceId)
          throw new Error("This Collection belongs to another workspace.");
        return tracked(async () =>
          host.migrationPreviewPage(owner, { ...input, signal: signal(input.signal) }),
        );
      },
      discardMigrationCandidate(input: Parameters<typeof host.discardMigration>[1]) {
        assertCurrent();
        if (input.workspaceId !== workspaceId)
          throw new Error("This Collection belongs to another workspace.");
        return tracked(async () =>
          host.discardMigration(owner, { ...input, signal: signal(input.signal) }),
        );
      },
      prepareExport(datasetId: string, input: { signal?: AbortSignal } = {}) {
        return tracked(async () => {
          const archive = await host.exportRecovery(owner, {
            workspaceId,
            datasetId,
            signal: signal(input.signal),
          });
          return { ...archive, maxBytes: maxStoredBytes + 2 * 1024 * 1024 };
        });
      },
      transferStatus(datasetId: string) {
        assertCurrent();
        return transfers.status(datasetId);
      },
      transferInFlight(datasetId: string) {
        assertCurrent();
        return transfers.inFlight(datasetId);
      },
      // The fence and a finished move tell the automation runner, which reads the transfer record again. A stop
      // changes nothing it reads: the reads a change sets off would resume the move, and its next stop would set off more.
      transferToShared(input: {
        datasetId: string;
        targetOrigin: string;
        target: DatasetTransferTarget;
        signal?: AbortSignal;
      }) {
        return tracked(() =>
          trackDatasetOperation(input.datasetId, () =>
            transfers.transfer({ ...input, signal: signal(input.signal) }),
          ),
        ).then(moved);
      },
      /** Even a stale grant or a restorable app can depend on the old field list. */
      privateList(datasetId: string) {
        assertCurrent();
        if (
          options.collectionsServer?.() ||
          transfers.status(datasetId) !== null ||
          intakesFor(datasetId).length ||
          db
            .prepare(
              "SELECT 1 FROM dohc_dataset_imports WHERE workspace_id=? AND dataset_id=? AND phase<>'claimed'",
            )
            .get(workspaceId, datasetId)
        )
          return false;
        const page = host.permissions(owner, { workspaceId, datasetId, limit: 1 });
        if (page.permissions.length || page.nextCursor !== null) return false;
        return !db
          .prepare(`SELECT 1 FROM (
          SELECT dataset_id AS id, candidate FROM local_dataset_apps
          UNION ALL SELECT resource_id AS id, candidate FROM local_app_history WHERE kind='dataset'
        ) WHERE id=? OR EXISTS (
          SELECT 1 FROM json_each(candidate,'$.capabilities')
          WHERE json_extract(value,'$.kind')='dataset' AND json_extract(value,'$.datasetId')=?
        ) LIMIT 1`)
          .get(datasetId, datasetId);
      },
      withExclusiveDatasets<T>(
        datasetIds: readonly string[],
        callerSignal: AbortSignal | undefined,
        work: (exclusive: {
          approve: (input: Parameters<typeof runApprove>[0]) => ReturnType<typeof runApprove>;
          approveMigrationCandidate: (
            input: Parameters<typeof runApproveMigrationCandidate>[0],
            beforeCommit?: () => void,
          ) => ReturnType<typeof runApproveMigrationCandidate>;
        }) => Promise<T>,
      ): Promise<T> {
        return tracked(async () => {
          const unique = [...new Set(datasetIds)].sort();
          for (const datasetId of unique) {
            assertDatasetWritable(datasetId);
          }
          const token = Symbol("exclusive-dataset");
          for (const datasetId of unique) {
            exclusiveDatasets.set(datasetId, token);
          }
          try {
            const activeSignal = signal(callerSignal);
            activeSignal.throwIfAborted();
            // The exclusive token prevents new operations joining while these settle.
            const pendingOps = unique.flatMap((datasetId) => [
              ...(activeDatasetOperations.get(datasetId) ?? []),
            ]);
            if (pendingOps.length) await abortable(Promise.allSettled(pendingOps), activeSignal);
            assertCurrent();
            activeSignal.throwIfAborted();
            return await work({
              approve: (input) => runApprove(input, token),
              approveMigrationCandidate: (input, beforeCommit) =>
                runApproveMigrationCandidate(input, token, beforeCommit),
            });
          } finally {
            for (const datasetId of unique) {
              if (exclusiveDatasets.get(datasetId) === token) exclusiveDatasets.delete(datasetId);
            }
          }
        });
      },
      upload(input: LocalDatasetUpload, appContext?: LocalDatasetAppContext) {
        return tracked(() =>
          trackDatasetOperation(input.datasetId, async () => {
            signal(input.signal).throwIfAborted();
            checkRevision(input);
            const authorize = () => {
              assertCurrent();
              signal(input.signal).throwIfAborted();
              return appContext
                ? apps.resolveAuthority(appContext, {
                    workspaceId,
                    datasetId: input.datasetId,
                    access: { kind: "app", appId: appContext.publicationId },
                  }).principalKey
                : ownerId;
            };
            const principal = authorize();
            if (!(input.bytes instanceof Uint8Array))
              throw new Error("Invalid Collection file bytes.");
            const parsed = parseAppBackendUploadMeta({
              authorityRevision: input.revision,
              idempotencyKey: input.idempotencyKey,
              name: input.name,
              contentType: input.contentType,
              byteLength: input.bytes.byteLength,
            });
            const blob = await blobs.write(workspaceId, [input.bytes], {
              maxBytes: APP_BACKEND_UPLOAD_BYTES,
              contentType: parsed.contentType,
            });
            const { sha256, byteLength } = blob;
            let removed: string[] = [];
            const now = Date.now();
            try {
              return transaction(() => {
                const head = journal.head({ workspaceId, datasetId: input.datasetId }, () => {
                  authorize();
                });
                if (
                  !head.active ||
                  head.cursor.approvedRevisionHash !== checkRevision(input).revisionSha256
                )
                  throw new Error("This Collection changed. Reload the Collection.");
                const { name, contentType, idempotencyKey: retryKey } = parsed;
                const result = stageDatasetFile(
                  staged(input.datasetId, principal),
                  { retryKey, name, contentType, byteLength, sha256 },
                  now,
                  stagingLimits,
                );
                removed = result.removed;
                authorize();
                return { file: result.file, replayed: result.replayed };
              });
            } finally {
              // Unlinks happen only after the transaction ends, and only for bytes no committed row names.
              blob.release();
              blobs.unlinkUnreferenced(workspaceId, removed);
            }
          }),
        );
      },
      file(input: LocalDatasetFileRequest) {
        return tracked(async () => {
          signal(input.signal).throwIfAborted();
          checkRevision(input);
          return collected(transaction(() => readFileBytes(input, false)));
        });
      },
      invoke: (input: LocalDatasetInvocation) => invoke(input),
      invokeMany,
      query: (input: LocalDatasetInvocation) => invoke(input, true),
      action: (input: LocalDatasetInvocation) => invoke(input, false),
      querySql(input: {
        datasetId: string;
        sql: string;
        params?: PersistentSqlParam[];
        explain?: boolean;
        limit?: number;
        signal?: AbortSignal;
      }) {
        return tracked(() =>
          trackDatasetOperation(input.datasetId, () =>
            host.querySql(owner, {
              workspaceId,
              datasetId: input.datasetId,
              sql: input.sql,
              params: input.params,
              explain: input.explain,
              limit: input.limit,
              signal: signal(input.signal),
            }),
          ),
        );
      },
      async trace(input: { datasetId: string; limit?: number }) {
        return tracked(async () => host.trace(owner, { workspaceId, ...input }));
      },
      /** For main's automation executor only. Claims are this workspace's, from the host's ledger. */
      automations: {
        context(input: LocalDatasetAutomationContext): LocalDatasetAutomationContext {
          assertCurrent();
          const context = Object.freeze({
            automationId: input.automationId,
            claimId: input.claimId,
            depth: input.depth,
            person: input.person,
            authorizeOperation: input.authorizeOperation,
          });
          automationContexts.add(context);
          return context;
        },
        invoke(
          context: LocalDatasetAutomationContext,
          input: LocalDatasetInvocation,
        ): Promise<DatasetInvocationResult> {
          return tracked(() =>
            trackDatasetOperation(input.datasetId, async () => {
              if (input.undoOf !== undefined)
                throw new Error("Only a person editing the Collection can undo an edit.");
              checkInvocation(input);
              return host.invoke(context, {
                workspaceId,
                datasetId: input.datasetId,
                revision: input.revision,
                revisionSha256: input.revisionSha256,
                operationId: input.operationId,
                input: input.input,
                idempotencyKey: input.idempotencyKey,
                historyUndo: input.historyUndo,
                signal: signal(input.signal),
              });
            }),
          );
        },
        /**
         * Each approved, unarchived dataset's definition, and each dataset whose rules cannot be read.
         * A dataset moving or moved to a server is not here: the server runs its automations.
         */
        datasets(): {
          definitions: DatasetDefinition[];
          failures: Array<{ datasetId: string; error: unknown }>;
        } {
          assertCurrent();
          const definitions: DatasetDefinition[] = [],
            failures: Array<{ datasetId: string; error: unknown }> = [];
          // Each dataset's rules are read on their own, so one that cannot be read hides no other.
          for (const datasetId of host.datasetIds(owner, { workspaceId })) {
            if (transfers.status(datasetId) !== null) continue;
            try {
              definitions.push(host.approvedRevision(owner, { workspaceId, datasetId }).definition);
            } catch (error) {
              failures.push({ datasetId, error });
            }
          }
          return { definitions, failures };
        },
        /** Invokes an operation as the owner, the person on this computer, as an Undo does. */
        invokeAsOwner: (input: LocalDatasetInvocation) => invoke(input),
        /** Whether people can use the dataset now. An archived one keeps its grants. */
        active(datasetId: string): boolean {
          assertCurrent();
          return host.approvedArtifacts(owner, { workspaceId, datasetId }).active;
        },
        /** The dataset's current data grants: each principal and the operations it may use. */
        dataGrants(datasetId: string): {
          workspaceId: string;
          grants: Array<{ principalKey: string; operationIds: string[] }>;
        } {
          assertCurrent();
          const grants: Array<{ principalKey: string; operationIds: string[] }> = [];
          for (let after: string | undefined; ;) {
            const page = host.permissions(owner, { workspaceId, datasetId, after, limit: 100 });
            for (const permission of page.permissions) {
              const operationIds = (permission.metadata as { operationIds?: unknown }).operationIds;
              if (permission.kind !== "data" || !permission.current || !Array.isArray(operationIds))
                continue;
              grants.push({
                principalKey: permission.principal,
                operationIds: operationIds.filter(
                  (value): value is string => typeof value === "string",
                ),
              });
            }
            if (page.nextCursor === null) return { workspaceId, grants };
            after = page.nextCursor;
          }
        },
        revision(datasetId: string): DatasetRevision {
          assertCurrent();
          return host.approvedRevision(owner, { workspaceId, datasetId });
        },
        /** Whether dohc generated the dataset's operations, the only ones automations can use at launch. */
        generated(datasetId: string): boolean {
          assertCurrent();
          const approved = host.approvedArtifacts(owner, { workspaceId, datasetId });
          return hasGeneratedDatasetOperations(
            approved.operationSource,
            approved.revision.definition,
          );
        },
        /** Whether an invocation under a saved revision would still run under the rules approved now. */
        resolves(reference: {
          datasetId: string;
          revision: number;
          revisionSha256: string;
        }): boolean {
          assertCurrent();
          try {
            resolveCompatibleDatasetRevision(
              db,
              { workspaceId, datasetId: reference.datasetId },
              reference,
            );
            return true;
          } catch (error) {
            if (error instanceof DatasetHostError) return false;
            throw error;
          }
        },
        subscribe(datasetId: string, subscription: DatasetAutomationSubscription) {
          assertCurrent();
          host.automationClaims.subscribe({ workspaceId, datasetId }, subscription);
        },
        unsubscribe(datasetId: string, automationId: string) {
          assertCurrent();
          host.automationClaims.unsubscribe({ workspaceId, datasetId }, automationId);
        },
        subscriptions() {
          assertCurrent();
          return host.automationClaims.subscriptions(workspaceId);
        },
        next() {
          assertCurrent();
          return host.automationClaims.next(workspaceId);
        },
        settle(
          started: Pick<DatasetAutomationClaim, "claimId" | "attempts">,
          outcome: Parameters<typeof host.automationClaims.settle>[1],
        ) {
          assertCurrent();
          return host.automationClaims.settle(
            { workspaceId, claimId: started.claimId, attempts: started.attempts },
            outcome,
          );
        },
        release(started: Pick<DatasetAutomationClaim, "claimId" | "attempts">) {
          assertCurrent();
          host.automationClaims.release({
            workspaceId,
            claimId: started.claimId,
            attempts: started.attempts,
          });
        },
        retry(claimId: string) {
          assertCurrent();
          return host.automationClaims.retry({ workspaceId, claimId });
        },
        claims(automationId: string, page?: { before?: string; limit?: number }) {
          assertCurrent();
          return host.automationClaims.claims(workspaceId, automationId, page);
        },
        pruneHistory(keep: readonly string[]) {
          assertCurrent();
          return host.automationClaims.pruneHistory(workspaceId, keep);
        },
        claim(automationId: string, claimId: string) {
          assertCurrent();
          return host.automationClaims.claim(workspaceId, automationId, claimId);
        },
        failures() {
          assertCurrent();
          return host.automationClaims.failures(workspaceId);
        },
        /**
         * Claims a press by `pressedBy`, the account main pressed for. Every
         * person on this computer is the owner of its datasets, so the run
         * uses the owner's approved operations, which are theirs, through the
         * automation caller.
         */
        press(
          datasetId: string,
          input: Omit<DatasetPressInput, "presser"> & {
            pressedBy: string;
            by: AutomationPressActor;
          },
        ): DatasetPressed {
          assertCurrent();
          const { pressedBy, by, ...press } = input;
          // An agent's press carries its run's depth; the dataset has no agent origin to record.
          const agent = by.kind === "agent" ? { agent: { depth: by.depth } } : {};
          return host.automationClaims.press({
            workspaceId,
            datasetId,
            ...press,
            presser: { kind: "owner", userId: pressedBy, ...agent },
          });
        },
        /** Throws why this host cannot take a press of this button, as `press` would. */
        assertPressable(datasetId: string, button: Pick<DatasetPressInput, "tableId" | "fieldId">) {
          assertCurrent();
          host.automationClaims.assertPressable({ workspaceId, datasetId, ...button });
        },
        /** A press the ledger remembers, with its claim, or null. */
        pressed(pressId: string) {
          assertCurrent();
          return host.automationClaims.pressed(workspaceId, pressId);
        },
      },
      /** For main's link publishing only: each published link and where its accepted responses go. */
      intakes: {
        changeRefusal,
        list(): IntakeRecord[] {
          assertCurrent();
          return intakes.list();
        },
        /** Saves a link the owner confirmed, and lets it create on its list through the link's own app access. */
        save(value: IntakeRecord): void {
          assertCurrent();
          const record = parseIntakeRecord(value),
            { datasetId } = record.local,
            appId = intakeAppId(record.deploymentId);
          const previous = intakes.get(record.deploymentId);
          if (previous) {
            // Ending a link only records that it ended. A non-breaking local migration may have
            // advanced `previous.local` while the relay revoke was in flight.
            const next =
              record.phase === "draining" && record.local.revision < previous.local.revision
                ? {
                    ...record,
                    local: previous.local,
                    listName: previous.listName,
                    fields: previous.fields,
                  }
                : record;
            assertIntakeSuccessor(previous, next);
            if (next.phase === "draining")
              return transaction(() => charge(null, intakes.put(next)));
          } else {
            const count = intakes.count();
            if (count >= INTAKE_LIMITS.links)
              throw new Error(
                `A home can keep at most ${INTAKE_LIMITS.links} published links. This one has ${count}. End a link to publish another.`,
              );
            if (
              db
                .prepare("SELECT 1 FROM dohc_dataset_catalog WHERE workspace_id=? AND dataset_id=?")
                .get(workspaceId, record.deploymentId)
            )
              throw new Error("This link id is already in use. Publish the app again.");
          }
          const put = () => charge(null, intakes.put(record));
          intakeHere(datasetId);
          assertDatasetWritable(datasetId);
          intakeColumns(
            resolveCompatibleDatasetRevision(db, { workspaceId, datasetId }, record.local),
            record.local,
            record.fields,
          );
          const bound = db
            .prepare(
              "SELECT binding_json FROM dohc_dataset_bindings WHERE workspace_id=? AND dataset_id=? AND app_id=?",
            )
            .get(workspaceId, datasetId, appId)?.binding_json;
          // An unchanged binding keeps its token, so a delivery under way still commits.
          if (bound === JSON.stringify(record.local)) transaction(put);
          else
            host.setBindings(
              owner,
              { workspaceId, operations: [{ datasetId, appId, binding: record.local }] },
              put,
            );
        },
        /** Forgets an ended link and its app access. The list and the records it delivered stay. */
        remove(deploymentId: string): void {
          assertCurrent();
          const record = intakes.get(deploymentId);
          if (!record) return;
          if (record.phase === "live") throw new Error("End this link before removing it.");
          const { datasetId } = record.local,
            appId = intakeAppId(deploymentId);
          const drop = () => charge(null, -intakes.delete(deploymentId));
          // A deleted list took the binding with it.
          if (
            db
              .prepare(
                "SELECT 1 FROM dohc_dataset_bindings WHERE workspace_id=? AND dataset_id=? AND app_id=?",
              )
              .get(workspaceId, datasetId, appId)
          )
            host.setBindings(
              owner,
              { workspaceId, operations: [{ datasetId, appId, binding: null }] },
              drop,
            );
          else transaction(drop);
        },
        /**
         * Adds one accepted response to the link's list, once: a retry with the
         * same row returns the first result. `assertCurrent` checks the account
         * and home again inside the commit.
         */
        deliver(input: {
          deploymentId: string;
          rowId: string;
          values: Record<string, IntakeFieldValue>;
          signal: AbortSignal;
          assertCurrent(): void;
        }): Promise<void> {
          return tracked(async () => {
            input.assertCurrent();
            const record = intakes.get(input.deploymentId);
            if (!record) throw new Error("This link is no longer saved on this computer.");
            const { datasetId, revision, revisionSha256 } = record.local;
            await trackDatasetOperation(datasetId, async () => {
              intakeHere(datasetId);
              const pinned = resolveCompatibleDatasetRevision(
                db,
                { workspaceId, datasetId },
                record.local,
              );
              intakeColumns(pinned, record.local, record.fields);
              const body = intakeInput(record, input.values);
              const context: IntakeContext = Object.freeze({
                intake: record.deploymentId,
                assertCurrent: input.assertCurrent,
              });
              intakeContexts.add(context);
              const operationId = intakeOperationId(record);
              const idempotencyKey = intakeRetryKey(record.deploymentId, input.rowId);
              const access = { kind: "app" as const, appId: intakeAppId(record.deploymentId) };
              try {
                await host.invoke(context, {
                  workspaceId,
                  datasetId,
                  revision,
                  revisionSha256,
                  operationId,
                  input: body,
                  idempotencyKey,
                  access,
                  signal: signal(input.signal),
                });
              } catch (error) {
                // If a non-breaking local migration advanced `record.local` between local commit
                // and relay ack, replay cleanly when a durable receipt matches an earlier approved
                // revision with the exact same operation and input.
                if (
                  error instanceof JournalError &&
                  error.code === "conflict" &&
                  error.message.includes("retry key")
                ) {
                  input.assertCurrent();
                  const callerKey = sha256Hex(
                    JSON.stringify([intakePrincipal(workspaceId, record.deploymentId), access]),
                  );
                  const receipt = db
                    .prepare(
                      "SELECT payload_sha256 FROM dohc_dataset_receipts WHERE workspace_id=? AND dataset_id=? AND caller_key=? AND idempotency_key=?",
                    )
                    .get(workspaceId, datasetId, callerKey, idempotencyKey) as
                    | { payload_sha256: string }
                    | undefined;
                  if (receipt) {
                    const historyRows = db
                      .prepare(
                        "SELECT revision_json FROM dohc_dataset_catalog_history WHERE workspace_id=? AND dataset_id=?",
                      )
                      .all(workspaceId, datasetId) as Array<{ revision_json: string }>;
                    const matchedEarlier = historyRows.some((row) => {
                      const prev = parseDatasetRevision(JSON.parse(row.revision_json));
                      let prevBody: Record<string, unknown>;
                      try {
                        prevBody = intakeInput(
                          advanceIntakeLocalBinding(record, prev),
                          input.values,
                        );
                      } catch {
                        return false;
                      }
                      return (
                        sha256Hex(JSON.stringify([prev.revisionSha256, operationId, prevBody])) ===
                        receipt.payload_sha256
                      );
                    });
                    if (matchedEarlier) return;
                  }
                }
                throw error;
              }
            });
          });
        },
      },
      notifyExternalDatasetChanged(datasetId: string, revision?: number): void {
        notifyChange(datasetId, revision);
      },
      close(): Promise<void> {
        return (closePromise ??= (async () => {
          closed = true;
          for (const listener of [...changeListeners]) {
            try {
              listener(null);
            } catch {}
          }
          changeListeners.clear();
          pending.clear();
          lifetime.abort();
          await closeStore(
            // Admitted Collection responses settle within their own deadline and still record their outcomes.
            () => localApps.close(),
            // A withdrawal not sent by now is not sent, so it cannot undo an approval made after reopening.
            () => onServer.close(),
            () => Promise.allSettled([...active]),
            () => recovery.close(),
          );
        })());
      },
    };
    const workSummary = createWorkSummaryStore(db, transaction);
    appStore = createLocalAppStore({
      db,
      sources: [
        localDatasetAppStorage(db),
        localCollectionAppStorage(db),
        localUnconnectedAppStorage(db),
      ],
      assertCurrent,
      transaction,
      charge: (kind, resourceId, bytes) =>
        charge(kind === "dataset" && resourceId ? resourceId : null, bytes),
      maxHistoryBytes: Math.min(64 * 1024 * 1024, Math.floor(maxStoredBytes / 8)),
      markWork: (...args) => workSummary.markApp(...args),
      onApprovalChanged: () => previewStore.followMain(),
    });
    const previewStore = createLocalPreviewStore(assertCurrent, appStore.approval);
    const appsOver = (store: LocalAppStore, preview: boolean) => {
      const collections = createLocalCollectionApps({
        db,
        store,
        preview,
        workspaceId,
        assertCurrent,
        transaction: commit,
        charge: (bytes) => charge(null, bytes),
        engine() {
          if (!options.collectionEngine)
            throw new Error("Document Collection apps are unavailable here.");
          return options.collectionEngine();
        },
        author(activated) {
          if (!options.collectionAuthor)
            throw new Error("Document Collection apps are unavailable here.");
          return options.collectionAuthor(activated);
        },
      });
      const datasets = createLocalDatasetApps({
        db,
        store,
        preview,
        workspaceId,
        ownerId,
        assertCurrent,
        agentRun: () => options.agentRun?.() ?? null,
        localPersonId: () => options.localPersonId(),
        approved: (datasetId) => host.approvedArtifacts(owner, { workspaceId, datasetId }),
        bind: (operations, commit) =>
          preview ? commit() : host.setBindings(owner, { workspaceId, operations }, commit),
        invoke: (context, input) =>
          tracked(() =>
            trackDatasetOperation(input.datasetId, () =>
              host.invoke(context, { ...input, signal: signal(input.signal) }),
            ),
          ),
        upload: (context, input) => local.upload(input, context),
        readFile: (context, input, fileId) =>
          tracked(async () => {
            let opened: ReturnType<typeof readFileBytes> | undefined;
            try {
              opened = await host.readOperation(
                context,
                { ...input, signal: signal(input.signal) },
                (result) => {
                  if (
                    !result ||
                    typeof result !== "object" ||
                    Array.isArray(result) ||
                    Object.keys(result).length !== 1 ||
                    result.fileId !== fileId
                  )
                    throw new Error("This action does not grant access to the file.");
                  return (opened = readFileBytes({ ...input, fileId }, true));
                },
              );
            } catch (error) {
              await opened?.bytes.return?.();
              throw error;
            }
            return collected(opened);
          }),
        attempt(context, input, request) {
          const admitted = host.authorize(context, input);
          const authority = admitted.authority;
          if (admitted.operation.readOnly || !authority.appId)
            throw new Error("This action cannot keep a pending submission.");
          return attempts.request(
            {
              workspaceId,
              datasetId: input.datasetId,
              appId: authority.appId,
              principalKey: authority.principalKey,
              operationId: input.operationId,
              revisionSha256: input.revisionSha256,
            },
            request,
            () => {
              const current = host.authorize(context, input);
              if (
                current.operation.readOnly ||
                !db
                  .prepare(
                    "SELECT 1 FROM dohc_dataset_journals WHERE workspace_id=? AND dataset_id=? AND active=1 AND approved_revision_hash=?",
                  )
                  .get(workspaceId, input.datasetId, current.revision.revisionSha256) ||
                JSON.stringify(current.authority) !== JSON.stringify(authority)
              )
                throw new Error("This app approval changed. Prepare the app again.");
            },
          );
        },
        datasetRevision: localDatasetRevision,
        subscribeDatasets,
      });
      const onServer = createServerDatasetApps({
        store,
        preview,
        workspaceId,
        assertCurrent,
        agentRun: () => options.agentRun?.() ?? null,
        lifetime: lifetime.signal,
        datasetRevision: (datasetId) => serverRevisions.get(datasetId) ?? 0,
        subscribeDatasets,
        onDatasetRevision: notifyChange,
        ownerCopy: options.ownerCopy,
        runtime: options.runtime,
        compile,
        server: {
          approve: (candidate, signal) => serverApps().approve(candidate, signal),
          withdraw: (datasetId, publicationId, signal) =>
            serverApps().withdraw(datasetId, publicationId, signal),
          request: (publicationId, action, body, signal) =>
            serverApps().request(publicationId, action, body, signal),
          owner: (datasetId, route, body, signal) =>
            serverApps().owner(datasetId, route, body, signal),
          describe: (datasetId, signal) => serverApps().describe(datasetId, signal),
          isBindingCompatible: (datasetId, publicationId, binding, signal) =>
            serverApps().isBindingCompatible?.(datasetId, publicationId, binding, signal) ??
            Promise.resolve(false),
        },
      });
      const serverApps = () => {
        const server = options.collectionsServer?.();
        if (!server) throw new Error("This workspace's Collections are on this computer.");
        return server;
      };
      // A syncing workspace's apps reach its Collections on the server; asked each time, as sync can start or stop.
      const pick = () => (options.collectionsServer?.() ? onServer : datasets);
      const datasetApps: DatasetAppKind = {
        current: (...args) => pick().current(...args),
        checkBrowserPublication: (...args) => pick().checkBrowserPublication(...args),
        collectionForTable: (...args) => pick().collectionForTable(...args),
        activate: (...args) => pick().activate(...args),
        withdrawBinding: (...args) => pick().withdrawBinding(...args),
        describe: (...args) => pick().describe(...args),
        request: (...args) => pick().request(...args),
        readBrowserFile: (...args) => pick().readBrowserFile(...args),
        datasetRevisions: (...args) => pick().datasetRevisions(...args),
        subscribeDatasetChanges: (...args) => pick().subscribeDatasetChanges(...args),
      };
      return {
        datasets,
        onServer,
        apps: createLocalApps({
          store,
          adapters: {
            dataset: datasetApps,
            collection: collections,
            unconnected: createLocalUnconnectedApps({ store, workspaceId, assertCurrent }),
          },
          onPublicationChanged() {
            notifyChange(null);
            options.onAppsChanged?.();
          },
          localBudget: () => !options.collectionsServer?.() || Boolean(options.ownerCopy?.()),
          external: preview ? undefined : options.external,
          onServer: () => (options.collectionsServer?.() ? onServer : null),
          datasetPath: options.datasetPath,
          workSummary: preview ? undefined : workSummary,
        }),
      };
    };
    const main = appsOver(appStore, false);
    const preview = appsOver(previewStore, true);
    previews = preview;
    apps = main.datasets;
    onServer = main.onServer;
    localApps = routeLocalApps(main.apps, preview.apps);
    return { ...local, apps: localApps, workSummary };
  } catch (error) {
    closed = true;
    lifetime.abort();
    await closeStore().catch(() => undefined);
    throw error;
  }
}
export type LocalDatasetHost = Awaited<ReturnType<typeof createLocalDatasetHost>>;

const STORE_TABLE =
  "CREATE TABLE IF NOT EXISTS local_dataset_store(singleton INTEGER PRIMARY KEY CHECK(singleton=1),store_id TEXT NOT NULL) STRICT";
// A copy of the store that a move has not renamed into place yet.
const MOVING_FILE = `${STORE_FILE}.moving`;
const sqliteFiles = (path: string) =>
  [path, `${path}-wal`, `${path}-shm`, `${path}-journal`] as const;

const statOrNull = (path: string) =>
  lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  });

// Each store file that exists is a plain file with one name.
async function assertStoreFiles(path: string): Promise<void> {
  for (const filePath of [path, `${path}-wal`, `${path}-shm`]) {
    const stat = await statOrNull(filePath);
    if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1))
      throw new Error("Invalid Collection storage file.");
  }
}

// A Collection folder in `.dohc/local`, which only the engine's open
// prepares. It waits for an open already under way, never starts one, and
// refuses if the folder still isn't ready.
function folderOnceOpened(
  localState: LocalStateWorkspace,
  folder: LocalDatasetFolder,
): Promise<string> {
  return retryAfterLocalStateOpen(localState, () => localDatasetFolder(localState, folder));
}

// The folder of the store at `store`, such as OLD_STORE_PATH, once each
// folder on the way is a real folder inside the workspace, or null when one
// is not there. Creates nothing.
async function storeFolderOf(root: string, store: string): Promise<string | null> {
  let directory = root;
  for (const part of store.split("/").slice(0, -1)) {
    directory = join(directory, part);
    const stat = await statOrNull(directory);
    if (stat === null) return null;
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      resolve(await realpath(directory)) !== resolve(directory)
    )
      throw new Error("Collection storage must remain inside this workspace.");
  }
  return directory;
}

// Runs `work` on the store in .dohc/local, or else on one not yet moved from
// .dohc/datasets, or on null when neither is there. Creates nothing. On
// Windows a store in .dohc/local is used only while the engine's open holds
// that folder, as every reader of it is: a folder that was missing when
// dohc looked has no open behind it, so a store there now is not used.
async function withStoreHere<T>(
  root: string,
  work: (path: string | null) => Promise<T>,
): Promise<T> {
  const inLocalState = async (): Promise<{ value: T } | null> => {
    const folder = await storeFolderOf(root, STORE_PATH),
      path = folder && join(folder, STORE_FILE);
    if (!path || !(await statOrNull(path))) return null;
    await assertStoreFiles(path);
    return { value: await work(path) };
  };
  const here =
    process.platform === "win32"
      ? await readOwnedLocalState(root, (dir) =>
          dir === null ? Promise.resolve(null) : inLocalState(),
        )
      : await inLocalState();
  if (here) return here.value;
  const folder = await storeFolderOf(root, OLD_STORE_PATH),
    old = folder && join(folder, STORE_FILE);
  if (!old || !(await statOrNull(old))) return work(null);
  await assertStoreFiles(old);
  return work(old);
}

const sqlite = () => createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

// A read-only connection still reads the -wal, but never checkpoints into
// the store or removes its -wal and -shm when it closes. It may create the
// -shm index, and an empty -wal when there is none.
function openStore(path: string, readOnly = false): DatabaseSync {
  return new (sqlite().DatabaseSync)(sqliteFilePath(path), { allowExtension: false, readOnly });
}

/** The id the store keeps for the record to name, or null when it keeps none. */
function storeIdOf(db: DatabaseSync): string | null {
  if (
    !preparedStatement(
      db,
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='local_dataset_store'",
    ).get()
  )
    return null;
  const row = preparedStatement(
    db,
    "SELECT store_id FROM local_dataset_store WHERE singleton=1",
  ).get();
  return row ? String(row.store_id) : null;
}

const tableCount = (db: DatabaseSync) =>
  Number(db.prepare("SELECT count(*) AS count FROM sqlite_master").get()!.count);

// Writes a file's bytes, or a folder's entries, to disk. Windows opens no folder.
async function flush(path: string, folder = false): Promise<void> {
  if (folder && process.platform === "win32") return;
  await syncAndClose(await openFile(path, folder ? "r" : "r+"));
}

/**
 * Copies the store the record names from .dohc/datasets, which iCloud Drive
 * syncs, to `path` in .dohc/local, which it skips. With Optimize Mac
 * Storage, iCloud Drive can keep a synced file's bytes only in iCloud, and
 * moving such a file out of the synced folder can lose them. So SQLite
 * reads the old store read-only, which downloads it, and its backup API
 * copies it page by page, -wal included, off the main thread. The copy is
 * reopened to check its id and flushed under another name. Before the
 * rename to `path`, and before each retry of it, `held` checks that the
 * record still names this installation and store, so `path` is either
 * missing or this store whole.
 * A crash before the rename leaves the old store, which the next open
 * copies again.
 */
async function copyOldStore(
  root: string,
  path: string,
  storeId: string,
  held: () => void,
): Promise<void> {
  const folder = await storeFolderOf(root, OLD_STORE_PATH),
    old = folder && join(folder, STORE_FILE);
  if (!old || !(await statOrNull(old))) throw new CollectionsRefusalError({ kind: "missing" });
  await assertStoreFiles(old);
  const copy = join(dirname(path), MOVING_FILE);
  try {
    const source = openStore(old, true);
    try {
      if (storeIdOf(source) !== storeId)
        throw new CollectionsRefusalError({ kind: "replaced", path: OLD_STORE_PATH });
      await sqlite().backup(source, sqliteFilePath(copy));
    } finally {
      source.close();
    }
    const db = openStore(copy);
    try {
      if (storeIdOf(db) !== storeId) throw new Error("The copy is not the store.");
    } finally {
      db.close();
    }
    await flush(copy);
    held();
    await renameWithRetry(copy, path, {}, async () => held());
  } catch (error) {
    await Promise.all(sqliteFiles(copy).map((file) => rm(file, { force: true }))).catch(
      () => undefined,
    );
    if (error instanceof CollectionsRefusalError) throw error;
    throw new Error(
      `dohc could not copy this workspace's Collections to ${STORE_PATH}, so they stay in ${OLD_STORE_PATH}. Try again.`,
      { cause: error },
    );
  }
  await flush(dirname(path), true);
}

/**
 * Once the store opened in .dohc/local, puts what is left in .dohc/datasets
 * in the system trash, where a person can still recover it: a store with
 * this store's id, then its -wal, -shm and -journal, and those files alone
 * once their store is gone. A store with another id may be another
 * computer's, so it stays. Before each file, `held` checks that the record
 * still names this installation and store, and its refusal stops the trash.
 * Any other failure leaves the files for the next open.
 */
async function trashOldStore(
  root: string,
  storeId: string,
  trashItem: ((path: string) => Promise<void>) | undefined,
  held: () => void,
): Promise<void> {
  if (!trashItem) return;
  try {
    const folder = await storeFolderOf(root, OLD_STORE_PATH);
    if (folder === null) return;
    const [store, ...sidecars] = sqliteFiles(join(folder, STORE_FILE));
    if (await statOrNull(store)) {
      await assertStoreFiles(store);
      const db = openStore(store, true);
      try {
        if (storeIdOf(db) !== storeId) return;
      } finally {
        db.close();
      }
      held();
      await trashItem(store);
    }
    for (const file of sidecars)
      if (await statOrNull(file)) {
        held();
        await trashItem(file);
      }
  } catch (error) {
    if (error instanceof CollectionsRefusalError) throw error;
    console.warn(
      `[desktop] dohc left the Collections store in ${OLD_STORE_PATH} and will try again at the next open:`,
      error,
    );
  }
}

// Opens the store this installation keeps, or creates it, before anything
// else is made: another computer's Collections, a store that is not
// there, and a store the record does not name are refused. A new store is
// a file this call creates, never one that arrived meanwhile, even empty.
// It takes its id before the record names it. The store is in .dohc/local,
// so it waits for the engine's open to prepare that folder. A store the
// record names that is still in .dohc/datasets is copied here first, unless
// one is here already: that one wins, and a store with another id here is
// refused without touching either. The record can change while this waits
// for the engine or copies, so it is checked again before the copy takes
// the store's place and before the old store goes to the trash.
async function openHeldStore(
  root: string,
  localState: LocalStateWorkspace,
  holder: CollectionsHolderCheck,
  trashItem: ((path: string) => Promise<void>) | undefined,
): Promise<{ db: DatabaseSync; path: string }> {
  const { workspaceId } = localState;
  const admission: CollectionsAdmission = await admitCollectionsStore(root, workspaceId, holder);
  const path = join(await folderOnceOpened(localState, "store"), STORE_FILE);
  // The engine's open that prepared the store's folder. On Windows what dohc
  // opens there counts only while that open still holds the folder.
  const prepared = currentLocalStateOpen(localState);
  const held = createHoldingCheck(root, workspaceId, holder, () =>
    admission.kind === "open" ? admission.storeId : null,
  );
  if (admission.kind === "open") {
    // A copy a crash left before its rename.
    await Promise.all(
      sqliteFiles(join(dirname(path), MOVING_FILE)).map((file) => rm(file, { force: true })),
    );
    if (!(await statOrNull(path))) await copyOldStore(root, path, admission.storeId, held);
  }
  await assertStoreFiles(path);
  if (admission.kind === "create") {
    await writeFile(path, "", { flag: "wx" }).catch((error: NodeJS.ErrnoException) => {
      throw error.code === "EEXIST" ? new CollectionsRefusalError({ kind: "unclaimed" }) : error;
    });
  }
  const db = openStore(path);
  try {
    // First, so a workspace that closed meanwhile is refused as not opened, not as replaced.
    if (process.platform === "win32" && !prepared?.current())
      throw new LocalStateUnavailableError("not-opened");
    if (admission.kind === "open" && storeIdOf(db) !== admission.storeId)
      throw new CollectionsRefusalError({ kind: "replaced", path: STORE_PATH });
    if (admission.kind === "create") {
      if (tableCount(db) !== 0) throw new CollectionsRefusalError({ kind: "unclaimed" });
      db.exec(`BEGIN IMMEDIATE; ${STORE_TABLE};`);
      try {
        db.prepare("INSERT INTO local_dataset_store VALUES(1,?)").run(admission.storeId);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      await recordCollectionsStore(
        root,
        workspaceId,
        holder.here(),
        admission.storeId,
        admission.seen,
      );
    }
    if (admission.kind === "open") {
      held();
      await trashOldStore(root, admission.storeId, trashItem, held);
    }
    return { db, path };
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * The id the workspace's store keeps, or null when it keeps none or is not
 * there. A store not yet moved from .dohc/datasets counts. Creates no store.
 */
export async function localDatasetStoreId(workspaceRoot: string): Promise<string | null> {
  return withStoreHere(await realpath(workspaceRoot), async (path) => {
    if (path === null) return null;
    const db = openStore(path, true);
    try {
      return storeIdOf(db);
    } finally {
      db.close();
    }
  });
}

type StoredApproval = {
  appRoot: string;
  publicationId: string;
  candidate: AppPublicationCandidate;
};
/** Main's active approvals, or the one of `appRoot`, read without opening the store for work. */
async function readActiveApprovals(
  workspaceRoot: string,
  appRoot?: string,
): Promise<StoredApproval[]> {
  return withStoreHere(await realpath(workspaceRoot), async (path) => {
    if (path === null) return [];
    const db = openStore(path, true);
    try {
      const exists = (table: string) =>
        db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(table) !== undefined;
      if (!exists("local_app_roots")) return [];
      return (["collection", "dataset", "unconnected"] as const).flatMap((kind) => {
        const table = `local_${kind}_apps`;
        if (!exists(table)) return [];
        const rows = db
          .prepare(
            `SELECT r.app_root AS appRoot, p.publication_id AS publicationId, p.candidate FROM local_app_roots r JOIN ${table} p
               ON r.active_kind=?1 AND p.publication_id=r.active_publication_id AND p.active=1 AND p.authority_revision=r.revision
             WHERE ?2 IS NULL OR r.app_root=?2 ORDER BY appRoot`,
          )
          .all(kind, appRoot ?? null) as Array<Record<keyof StoredApproval, string>>;
        return rows.map((row) => ({ ...row, candidate: JSON.parse(row.candidate) }));
      });
    } finally {
      db.close();
    }
  });
}

export async function readLocalAppApproval(
  workspaceRoot: string,
  appRoot: string,
): Promise<StoredApproval | null> {
  return (await readActiveApprovals(workspaceRoot, appRoot))[0] ?? null;
}

export async function readLocalAppApprovals(workspaceRoot: string): Promise<
  Array<{
    appRoot: string;
    versionId: string;
    sourceRevision: string;
    targets: string[];
    manifestSha256: string | null;
  }>
> {
  return (await readActiveApprovals(workspaceRoot)).map(({ appRoot, candidate }) => ({
    appRoot,
    versionId: candidate.versionId,
    sourceRevision: candidate.sourceRevision,
    targets: candidate.capabilities.map((capability) =>
      capability.kind === "dataset"
        ? `dataset-id:${capability.datasetId}`
        : `collection:${capability.collectionPath}`,
    ),
    manifestSha256:
      candidate.inputs.find((input) => input.path === `${appRoot}/app.publish.json`)?.sha256 ??
      null,
  }));
}

/**
 * Writes `storeId` into the workspace's existing store, so a record can
 * name it: the one in .dohc/local, or else one not yet moved from
 * .dohc/datasets, which the holder moves when it next opens. Refuses a store
 * that belongs to another workspace, and never creates one.
 */
export async function adoptLocalDatasetStore(
  workspaceRoot: string,
  workspaceId: string,
  storeId: string,
): Promise<void> {
  const root = await realpath(workspaceRoot);
  await withStoreHere(root, async (path) => {
    if (path === null)
      throw new Error(
        `dohc could not find ${STORE_PATH}. Restore it from a backup, then try again.`,
      );
    const db = openStore(path);
    try {
      db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
      try {
        if (tableCount(db) === 0) {
          // A file with no store in it may be one still syncing from another
          // computer. In .dohc/local, it is one a creation cut short.
          throw new Error(
            path === join(root, ...STORE_PATH.split("/"))
              ? `${STORE_PATH} is empty. Delete it, then try again.`
              : `${OLD_STORE_PATH} is empty here, and may still be syncing from another computer. Try again once it has synced.`,
          );
        }
        const identity = db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='local_dataset_identity'",
          )
          .get()
          ? db.prepare("SELECT workspace_id FROM local_dataset_identity WHERE singleton=1").get()
          : undefined;
        if (identity && identity.workspace_id !== workspaceId)
          throw new Error("This Collection store belongs to another workspace.");
        db.exec(STORE_TABLE);
        db.prepare("INSERT OR REPLACE INTO local_dataset_store VALUES(1,?)").run(storeId);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } finally {
      db.close();
    }
  });
}

/**
 * Whether the workspace already has its local store, in .dohc/local or not
 * yet moved from .dohc/datasets, so opening it moves it. Checking never
 * creates one.
 */
export async function localDatasetStoreExists(workspaceRoot: string): Promise<boolean> {
  const found = await Promise.all(
    [STORE_PATH, OLD_STORE_PATH].map((path) =>
      lstat(join(workspaceRoot, path)).then(
        () => true,
        () => false,
      ),
    ),
  );
  return found.includes(true);
}
/** After attachment or engine reconnection, settles admitted Collection app responses in an existing store. */
export async function reconcileExistingLocalCollectionApps(
  workspaceRoot: string,
  open: () => Promise<Pick<LocalDatasetHost, "apps">>,
): Promise<void> {
  if (await localDatasetStoreExists(workspaceRoot)) (await open()).apps.reconcile();
}
