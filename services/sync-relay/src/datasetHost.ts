import {
  isShareAccessValue,
  visibleSharePath,
  type ShareAccess,
} from "@dohc/security-contract/share-selector";
import { createDatasetAutomations, createDatasetAutomationAuthority } from "./datasetAutomations";
import { createDatasetWebhooks } from "./datasetWebhooks";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { statfsSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import {
  resolveCompatibleDatasetRevision,
  createDatasetHost,
  DatasetHostError,
  frozen,
  type DatasetAuthority,
  type DatasetAccess,
  type DatasetHostOptions,
  type DatasetDataGrant,
  type DatasetGovernor,
} from "@dohc/app-backend-runtime/dataset-host";
import type {
  AppBackendBinaryUploadMeta,
  AppBackendJson,
} from "@dohc/security-contract/app-backend";
import type { PublicEditRelease } from "@dohc/security-contract";
import { createDatasetJournal } from "@dohc/app-backend-runtime/journal";
import { createDatasetAttempts } from "@dohc/app-backend-runtime/dataset-attempts";
import type { DatasetAttemptRequest } from "@dohc/security-contract/dataset-attempts";
import {
  createDatasetSupervisor,
  type DatasetSupervisorOptions,
  DatasetStorageFullError,
} from "@dohc/app-backend-runtime/supervisor";
import { createRecoveryInstaller } from "@dohc/app-backend-runtime/recovery-install";
import {
  datasetColumnFields,
  type AppDatasetCapability,
  type DatasetRevision,
} from "@dohc/security-contract/dataset";
import {
  verifyAppDatasetCapability,
  hasGeneratedDatasetRevision,
} from "@dohc/security-contract/dataset-authorization";
import { datasetPrincipalKey } from "@dohc/security-contract/dataset-artifacts";
import {
  dohcDatasetOperations,
  generateDatasetOperations,
  ownDatasetOperations,
} from "@dohc/security-contract/dataset-operations";
import { exactRecord, firstTableRead } from "./recordReads";
import {
  parseAppPublicationCandidate,
  type AppPublicationCandidate,
  type AppPublicationLimits,
} from "@dohc/security-contract/app-publication";
import { resolveTargetCapability, type AppBackendAuth } from "./appBackendAuthority";
import type { StorageContext } from "./storage/context";
import { assertContentQuota, assertReopenCopyQuota } from "./storage/accountPlans";
import { SyncRelayQuotaExceededError } from "./storage/errors";
import { canvasShareOf } from "./storage/canvasShares";
import {
  canvasAppGrants,
  canvasPublicationId,
  prepareCanvasApproval,
  type CanvasApproval,
} from "./storage/canvasApps";
import { canvasAppSource } from "./storage/workReferences";
import { accountIsFenced } from "./storage/accountDeletion";
import { carriesAppGrant } from "@dohc/security-contract/app-grants";
import {
  activateOwnerPublication,
  activateSharedPublication,
  assertActiveDatasetBindings,
  pendingSharedPublication,
  publicationIdOf,
  requireLinkAppPublication,
  requirePublicationGrant,
  WHOLE_WORKSPACE,
} from "./storage/publications";
import { linkWriteRefusal } from "./storage/linkEnrollment";
import { authorizeShareGrantAction, authorizeShareAction } from "./shareAuthorization";
import { effectiveShareSelector, MAIN_VERSION_ID, targetVersionId } from "./shareFilter";
import { badRequest, notFound, relayError, RelayError } from "./errors";
import { createDatasetFiles } from "./storage/datasetFiles";
import {
  createDatasetBlobStore,
  moveInlineDatasetFiles,
} from "@dohc/app-backend-runtime/dataset-blobs";
import { accountName } from "./storage/accountNames";
import { createDatasetRecoveryFiles } from "./storage/datasetRecoveryFiles";
import { collectionFilePresent } from "./storage/collectionFilePresence";

const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const ownerPrincipalKey = (workspaceId: string) =>
  hash(JSON.stringify(["dohc-dataset-owner-v1", workspaceId]));
// A moved folder can reach the server as a delete and a later write, and a deleted file can come straight back.
const COLLECTION_MISSING_GRACE_MS = 120_000;
/**
 * Free disk room a Collection's copy leaves when it passes its account's storage limit: 1 GiB for everything else, and
 * three copies (file, rows and write-ahead log) for each of the four saves that may run at once, at 128 MiB each.
 */
const REOPEN_COPY_FREE_BYTES = 3 * 1024 ** 3;

export interface RelayDatasetHostOptions {
  storage: StorageContext;
  directory: string;
  /** Collection file bytes. Unlike `directory`, never disposable. */
  blobDirectory: string;
  limits: AppPublicationLimits;
  /** Whether Edit links are released. An Edit link reaches an app's data only when they are. */
  publicEditRelease: PublicEditRelease | undefined;
  nowMs?: () => number;
  runtime?: DatasetSupervisorOptions["runtime"];
  maxWorkers?: number;
  replayCacheMs?: number;
  /** Free bytes on the disk that holds a folder. */
  freeBytes?: (directory: string) => number;
  maxParticipantsPerGrant?: number;
  compileOperations?: DatasetHostOptions<AppBackendAuth>["compileOperations"];
  onShutdownError(error: unknown): void;
  /** The deployment writer lock must be held before startup stage maintenance runs. */
  startupExclusive?: boolean;
}

export function datasetReferenceReadContainsRecord(
  result: unknown,
  primaryKeyFieldId: string,
  recordId: string | number,
): boolean {
  if (
    !result ||
    typeof result !== "object" ||
    Array.isArray(result) ||
    !("rows" in result) ||
    !Array.isArray(result.rows)
  )
    return false;
  return result.rows.some((row) => {
    if (!row || typeof row !== "object" || Array.isArray(row) || !("values" in row)) return false;
    const values = row.values;
    return (
      !!values &&
      typeof values === "object" &&
      !Array.isArray(values) &&
      (values as Record<string, unknown>)[primaryKeyFieldId] === recordId
    );
  });
}

/** An owner or named upload's metadata, sent ahead of its bytes. */
type DatasetUploadMeta = Omit<AppBackendBinaryUploadMeta, "authorityRevision" | "dataset">;
/** What an app's row on the server holds besides the app itself, counted as a binding's is. */
const localAppBytes = (appId: string) => Buffer.byteLength(appId) + 256;

/** The existing relay connection owns every authoritative dataset transaction. */
export async function createRelayDatasetHost(options: RelayDatasetHostOptions) {
  const { storage, limits, publicEditRelease } = options,
    nowMs = options.nowMs ?? Date.now,
    freeBytes =
      options.freeBytes ??
      ((directory: string) => {
        const { bavail, bsize } = statfsSync(directory);
        return bavail * bsize;
      });
  // Only artifact-verified revisions read from this host's catalog reach this cache.
  const generatedVerdicts = new Map<string, boolean>();
  function generatedRevision(approved: DatasetRevision): boolean {
    const cached = generatedVerdicts.get(approved.revisionSha256);
    if (cached !== undefined) return cached;
    const verdict = hasGeneratedDatasetRevision(approved);
    if (generatedVerdicts.size >= 64)
      generatedVerdicts.delete(generatedVerdicts.keys().next().value!);
    generatedVerdicts.set(approved.revisionSha256, verdict);
    return verdict;
  }
  const maxParticipantsPerGrant = options.maxParticipantsPerGrant ?? 1000;
  if (!Number.isSafeInteger(maxParticipantsPerGrant) || maxParticipantsPerGrant < 1)
    throw new Error("Invalid dataset participant limit.");
  const standing = storage.captureStanding();
  const transaction = <T>(run: () => T): T => storage.tx(run);
  // A deferred read takes no write lock and stamps nothing; the journal refuses a read that writes.
  const readTransaction = <T>(run: () => T): T => storage.readShareTx(run);
  const rawJournal = createDatasetJournal({ db: storage.db, transaction, readTransaction, nowMs });
  const journal: typeof rawJournal = {
    ...rawJournal,
    transitionCheckpoint(input) {
      const pin = storage.workspaces.intake(input.expected.workspaceId);
      if (!pin) return rawJournal.transitionCheckpoint(input);
      return rawJournal.transitionCheckpoint({
        ...input,
        account(allocation) {
          input.account?.(allocation);
          storage.db
            .prepare(
              "UPDATE sync_relay_intake_scopes SET revision_sha256 = ? WHERE workspace_id = ? AND dataset_id = ?",
            )
            .run(input.approvedRevisionHash, input.expected.workspaceId, input.expected.datasetId);
        },
      });
    },
  };
  storage.tx(() =>
    storage.db.exec(`CREATE TABLE IF NOT EXISTS sync_relay_dataset_usage (
    workspace_id TEXT NOT NULL, dataset_id TEXT NOT NULL, storage_bytes INTEGER NOT NULL CHECK(storage_bytes>=0),
    PRIMARY KEY(workspace_id,dataset_id),
    FOREIGN KEY(workspace_id) REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE
  ) STRICT;
  CREATE TABLE IF NOT EXISTS sync_relay_dataset_participants(
    workspace_id TEXT NOT NULL,dataset_id TEXT NOT NULL,grant_id TEXT NOT NULL,principal_key TEXT NOT NULL,
    PRIMARY KEY(workspace_id,dataset_id,grant_id,principal_key),
    FOREIGN KEY(workspace_id,dataset_id) REFERENCES sync_relay_dataset_usage(workspace_id,dataset_id) ON DELETE CASCADE) STRICT;
  CREATE TABLE IF NOT EXISTS sync_relay_local_dataset_apps(
    workspace_id TEXT NOT NULL,app_id TEXT NOT NULL,dataset_id TEXT,owner_user_id TEXT NOT NULL,
    candidate TEXT NOT NULL,authority_revision INTEGER NOT NULL CHECK(authority_revision>=1),
    PRIMARY KEY(workspace_id,app_id),
    FOREIGN KEY(workspace_id) REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
    FOREIGN KEY(workspace_id,dataset_id) REFERENCES sync_relay_dataset_usage(workspace_id,dataset_id) ON DELETE CASCADE) STRICT;`),
  );
  // Apps approved on owners' computers before the server counted them toward storage are counted
  // once, so withdrawing one gives back only what was counted.
  storage.tx(() => {
    const marker = "local-dataset-app-storage-v1";
    if (storage.db.prepare("SELECT 1 FROM sync_relay_migrations WHERE migration_id=?").get(marker))
      return;
    const collection = storage.db.prepare(
      "UPDATE sync_relay_dataset_usage SET storage_bytes=storage_bytes+? WHERE workspace_id=? AND dataset_id=?",
    );
    const workspace = storage.db.prepare(
      "UPDATE sync_relay_workspace_usage SET usage_bytes=usage_bytes+? WHERE workspace_id=?",
    );
    for (const row of storage.db
      .prepare(
        "SELECT workspace_id,dataset_id,app_id,candidate FROM sync_relay_local_dataset_apps WHERE dataset_id IS NOT NULL",
      )
      .all()) {
      const bytes = localAppBytes(String(row.app_id)) + Buffer.byteLength(String(row.candidate));
      collection.run(bytes, row.workspace_id, row.dataset_id);
      workspace.run(bytes, row.workspace_id);
    }
    storage.db
      .prepare("INSERT INTO sync_relay_migrations (migration_id, completed_at_ms) VALUES (?, ?)")
      .run(marker, Date.now());
  });
  storage.tx(() => {
    const marker = "local-dataset-app-multi-v1";
    if (storage.db.prepare("SELECT 1 FROM sync_relay_migrations WHERE migration_id=?").get(marker))
      return;
    storage.db.exec(`CREATE TABLE sync_relay_local_dataset_apps_new(
      workspace_id TEXT NOT NULL,app_id TEXT NOT NULL,dataset_id TEXT,owner_user_id TEXT NOT NULL,
      candidate TEXT NOT NULL,authority_revision INTEGER NOT NULL CHECK(authority_revision>=1),
      PRIMARY KEY(workspace_id,app_id),
      FOREIGN KEY(workspace_id) REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
      FOREIGN KEY(workspace_id,dataset_id) REFERENCES sync_relay_dataset_usage(workspace_id,dataset_id) ON DELETE CASCADE) STRICT;
    INSERT INTO sync_relay_local_dataset_apps_new
      SELECT workspace_id,app_id,dataset_id,owner_user_id,candidate,authority_revision
      FROM sync_relay_local_dataset_apps;
    DROP TABLE sync_relay_local_dataset_apps;
    ALTER TABLE sync_relay_local_dataset_apps_new RENAME TO sync_relay_local_dataset_apps;`);
    storage.db
      .prepare("INSERT INTO sync_relay_migrations (migration_id, completed_at_ms) VALUES (?, ?)")
      .run(marker, Date.now());
  });
  // Earlier releases counted each Collection's size ceiling as stored (128 MiB by default), so
  // fifteen Collections filled a workspace. The ceiling is given back once. An import that hasn't
  // finished has no journal yet and was never charged one.
  storage.tx(() => {
    const marker = "dataset-size-ceilings-v1";
    if (storage.db.prepare("SELECT 1 FROM sync_relay_migrations WHERE migration_id=?").get(marker))
      return;
    const collection = storage.db.prepare(
      "UPDATE sync_relay_dataset_usage SET storage_bytes=storage_bytes-? WHERE workspace_id=? AND dataset_id=?",
    );
    const workspace = storage.db.prepare(
      "UPDATE sync_relay_workspace_usage SET usage_bytes=max(0,usage_bytes-?) WHERE workspace_id=?",
    );
    for (const row of storage.db
      .prepare(
        `SELECT u.workspace_id,u.dataset_id,min(u.storage_bytes,j.capacity_bytes) AS bytes
         FROM sync_relay_dataset_usage u JOIN dohc_dataset_journals j
         ON j.workspace_id=u.workspace_id AND j.dataset_id=u.dataset_id`,
      )
      .all()) {
      collection.run(row.bytes, row.workspace_id, row.dataset_id);
      workspace.run(row.bytes, row.workspace_id);
    }
    storage.db
      .prepare("INSERT INTO sync_relay_migrations (migration_id, completed_at_ms) VALUES (?, ?)")
      .run(marker, Date.now());
  });
  storage.tx(() =>
    storage.db.exec(`CREATE TABLE IF NOT EXISTS sync_relay_local_dataset_app_datasets(
      workspace_id TEXT NOT NULL,app_id TEXT NOT NULL,dataset_id TEXT NOT NULL,
      PRIMARY KEY(workspace_id,app_id,dataset_id),
      FOREIGN KEY(workspace_id,app_id) REFERENCES sync_relay_local_dataset_apps(workspace_id,app_id) ON DELETE CASCADE) STRICT;`),
  );
  // The relay's own private folder, which it keeps at the path it was given.
  await mkdir(options.directory, { recursive: true });
  const workers = await realpath(options.directory);
  const supervisor = await createDatasetSupervisor({
    journal,
    directory: async () => workers,
    runtime: options.runtime,
    maxWorkers: options.maxWorkers,
    replayCacheMs: options.replayCacheMs,
    // Everyone who opens a workspace's Collections uses its owner's turns.
    accountOf: ({ workspaceId }) =>
      storage.workspaces.owner(workspaceId) ?? `workspace:${workspaceId}`,
    nowMs,
    onMaintenanceError(scope, error) {
      if (error instanceof DatasetStorageFullError)
        console.warn("dataset_materialization_deferred", scope, String(error.cause));
      else console.warn("dataset_materialization_deferred", scope);
    },
    maintenanceStorage: {
      authorize: current,
      account({ scope: { workspaceId, datasetId }, bytes, needed }) {
        try {
          account(workspaceId, datasetId, bytes, false, needed ? assertReopenCopy : undefined);
        } catch (error) {
          if (needed && error instanceof SyncRelayQuotaExceededError)
            throw new DatasetStorageFullError(
              "There isn't enough storage to open this Collection. Its owner can permanently delete a Collection they don't need, or ask whoever runs the server for more room.",
              { cause: error },
            );
          throw error;
        }
      },
    },
  });
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (!closing) {
      storage.unavailable.removeEventListener("abort", unavailable);
      closing = supervisor.close();
    }
    return closing;
  };
  const unavailable = () => {
    void close().catch((error) => options.onShutdownError(error));
  };
  storage.unavailable.addEventListener("abort", unavailable, { once: true });
  if (storage.unavailable.aborted) {
    await close();
    standing();
  }

  function liveSignal(signal?: AbortSignal): AbortSignal {
    return AbortSignal.any(signal ? [storage.unavailable, signal] : [storage.unavailable]);
  }
  function current(): void {
    standing();
    if (closing) throw new Error("Dataset host is closed.");
  }
  const automationAuthority = createDatasetAutomationAuthority(current, storage);
  let webhooks!: ReturnType<typeof createDatasetWebhooks>;
  const automationListeners = new Set<(workspaceId: string, failed: boolean) => void>();
  function assertReopenCopy(_: StorageContext, workspaceId: string, bytes: number): void {
    assertReopenCopyQuota(storage, workspaceId, bytes, () => {
      for (const directory of [storage.options.directory, workers]) {
        let free: number;
        try {
          free = freeBytes(directory);
        } catch (cause) {
          throw new DatasetStorageFullError(
            "This Collection can't open because this server could not check how much room it has. Whoever runs it can see why in its log.",
            { cause },
          );
        }
        if (!(free >= REOPEN_COPY_FREE_BYTES))
          throw new DatasetStorageFullError(
            "This Collection can't open because this server is out of room. Whoever runs it needs to free up space.",
            {
              cause: new Error(
                `${directory} has ${free} bytes free. Opening a Collection past its account's limit needs ${REOPEN_COPY_FREE_BYTES}.`,
              ),
            },
          );
      }
    });
  }
  function account(
    workspaceId: string,
    datasetId: string,
    bytes: number,
    create = false,
    assertQuota: typeof assertContentQuota = assertContentQuota,
  ): void {
    checkAllocation(workspaceId, bytes, assertQuota);
    if (create)
      storage.db
        .prepare("INSERT INTO sync_relay_dataset_usage VALUES(?,?,?)")
        .run(workspaceId, datasetId, bytes);
    else {
      const changed = storage.db
        .prepare(
          "UPDATE sync_relay_dataset_usage SET storage_bytes=storage_bytes+? WHERE workspace_id=? AND dataset_id=?",
        )
        .run(bytes, workspaceId, datasetId);
      if (Number(changed.changes) !== 1) throw new Error("Dataset usage counter is missing.");
    }
    updateWorkspaceUsage(workspaceId, bytes);
  }
  function accountWorkspace(workspaceId: string, bytes: number): void {
    checkAllocation(workspaceId, bytes, assertContentQuota);
    updateWorkspaceUsage(workspaceId, bytes);
  }
  function checkAllocation(
    workspaceId: string,
    bytes: number,
    assertQuota: typeof assertContentQuota,
  ): void {
    current();
    if (!Number.isSafeInteger(bytes)) throw new Error("Invalid dataset allocation.");
    assertQuota(storage, workspaceId, bytes);
  }
  function updateWorkspaceUsage(workspaceId: string, bytes: number): void {
    const changed = storage.db
      .prepare(
        "UPDATE sync_relay_workspace_usage SET usage_bytes=usage_bytes+? WHERE workspace_id=?",
      )
      .run(bytes, workspaceId);
    if (Number(changed.changes) !== 1) throw new Error("Workspace usage counter is missing.");
  }
  /** The authority with a phone launch's checks, which the host runs at admission, before each commit and inside it. */
  function launched(auth: AppBackendAuth, authority: DatasetAuthority): DatasetAuthority {
    const launch = auth.kind === "named" ? auth.launch : undefined;
    return launch
      ? {
          ...authority,
          authorizeOperation: () => launch.authorizeOperation(),
          beforeCommit: () => launch.recheck(),
        }
      : authority;
  }
  function owner(auth: AppBackendAuth, workspaceId: string): DatasetAuthority {
    current();
    if (
      auth.kind !== "named" ||
      auth.workspaceId !== workspaceId ||
      !storage.workspaces.isOwnedBy(workspaceId, auth.userId)
    )
      throw notFound();
    return launched(auth, {
      caller: { kind: "owner", userId: auth.userId },
      principalKey: ownerPrincipalKey(workspaceId),
      person: auth.userId,
    });
  }
  function governor(
    auth: AppBackendAuth,
    key: { workspaceId: string; datasetId: string },
  ): DatasetGovernor {
    current();
    if (
      auth.kind === "named" &&
      auth.workspaceId === key.workspaceId &&
      !auth.agent &&
      !auth.launch &&
      !storage.workspaces.isOwnedBy(key.workspaceId, auth.userId)
    ) {
      throw new DatasetHostError(
        "not_authorized",
        "Only the Owner can change this Collection's rules.",
      );
    }
    const authority = resolveAuthority(auth, { ...key, access: { kind: "data" } });
    if (authority.caller.kind !== "owner" || authority.agent)
      throw new DatasetHostError("not_authorized", "You do not have access to this Collection.");
    return { role: "owner", userId: authority.caller.userId, token: JSON.stringify(authority) };
  }
  function approval(
    workspaceId: string,
    result: {
      revisionSha256: string;
      approvedBy: { userId: string | null; role: "owner" | "admin"; approvedAtMs: number } | null;
    },
  ) {
    const by = result.approvedBy;
    if (!by)
      return {
        revisionSha256: result.revisionSha256,
        approvedBy: null,
        needsOwnerConfirmation: false,
      };
    // Admins are gone, so an Admin's approval waits for the Owner to confirm it.
    const former = by.role === "admin";
    return {
      revisionSha256: result.revisionSha256,
      approvedBy: {
        role: by.role,
        name: by.userId === null ? null : accountName(storage, by.userId),
        former,
        approvedAtMs: by.approvedAtMs,
      },
      needsOwnerConfirmation: former,
    };
  }
  function enroll(workspaceId: string, datasetId: string, authority: DatasetAuthority) {
    if (authority.caller.kind !== "link") return;
    const grantId = authority.caller.grantId;
    storage.tx(() => {
      current();
      if (
        storage.db
          .prepare(
            "SELECT 1 FROM sync_relay_dataset_participants WHERE workspace_id=? AND dataset_id=? AND grant_id=? AND principal_key=?",
          )
          .get(workspaceId, datasetId, grantId, authority.principalKey)
      )
        return;
      const count = Number(
        storage.db
          .prepare(
            "SELECT count(*) AS n FROM sync_relay_dataset_participants WHERE workspace_id=? AND dataset_id=? AND grant_id=?",
          )
          .get(workspaceId, datasetId, grantId)!.n,
      );
      if (count >= maxParticipantsPerGrant)
        throw relayError("quota_exceeded", "App participant limit reached.");
      account(
        workspaceId,
        datasetId,
        Buffer.byteLength(
          JSON.stringify([workspaceId, datasetId, grantId, authority.principalKey]),
        ) + 128,
      );
      storage.db
        .prepare("INSERT INTO sync_relay_dataset_participants VALUES(?,?,?,?)")
        .run(workspaceId, datasetId, grantId, authority.principalKey);
    });
  }
  function namedGrant(workspaceId: string, grantId: string, userId: string) {
    const result = authorizeShareGrantAction({
      storage,
      grantId,
      principal: { kind: "user", userId },
      action: "read",
    });
    // A grant someone got by opening a share link reaches no Collection by name.
    if (
      !result.ok ||
      result.share.workspaceId !== workspaceId ||
      result.grant.parentGrantId !== null ||
      !isShareAccessValue(result.grant.access)
    )
      throw notFound();
    return { result, access: result.grant.access };
  }
  function named(workspaceId: string, grantId: string, userId: string): DatasetAuthority {
    const { result, access: effective } = namedGrant(workspaceId, grantId, userId);
    return {
      caller: { kind: "named", userId, grantId, access: effective, helper: false },
      principalKey: datasetPrincipalKey(workspaceId, grantId, userId),
      authorityToken: hash(
        JSON.stringify([result.grant.generation, result.share.selectorJson, effective, 0, null]),
      ),
      // Below Edit, a named caller runs read-only operations only, whatever its
      // data grant holds. `effective` is in the token above.
      ...(effective !== "edit" ? { operationCeiling: { readOnlyOnly: true } } : {}),
    };
  }
  function ownPublication(
    auth: Extract<AppBackendAuth, { kind: "named" }>,
    publicationId: string,
    row: Record<string, unknown>,
    candidate: AppPublicationCandidate,
  ) {
    const publisher = { workspaceId: auth.workspaceId, ownerUserId: String(row.owner_user_id) };
    if (
      auth.userId !== publisher.ownerUserId ||
      auth.grantId !== undefined ||
      (!auth.launch && !auth.device) ||
      candidate.versionId !== MAIN_VERSION_ID ||
      candidate.appRoot !== row.app_root ||
      publicationIdOf(publisher, hash(JSON.stringify(candidate))) !== publicationId
    )
      throw notFound();
    const authorityRevision = Number(row.authority_revision);
    const authority = {
      ...owner(auth, auth.workspaceId),
      authorityToken: String(authorityRevision),
    };
    return {
      candidate,
      authorityRevision,
      resolveAuthority: () => authority,
      ...(row.owner_state === "replaced" ? { replaced: true } : {}),
    };
  }
  function namedPublication(
    auth: Extract<AppBackendAuth, { kind: "named" }>,
    publicationId: string,
    activating = false,
  ): {
    candidate: AppPublicationCandidate;
    authorityRevision: number;
    resolveAuthority: (datasetId?: string) => DatasetAuthority;
    replaced?: boolean;
  } {
    const row = storage.db
      .prepare(
        "SELECT p.*,a.reference AS canvas_reference,a.approval_id FROM sync_relay_app_publications p LEFT JOIN sync_relay_canvas_apps a USING(publication_id) WHERE p.workspace_id=? AND p.publication_id=?",
      )
      .get(auth.workspaceId, publicationId);
    const pendingActivation =
      activating &&
      Boolean(row) &&
      row!.active === 0 &&
      row!.audience === "link" &&
      auth.userId === String(row!.owner_user_id) &&
      storage.workspaces.isOwnedBy(auth.workspaceId, String(row!.owner_user_id)) &&
      pendingSharedPublication(storage, publicationId) !== null;
    // A workspace-audience row, a Workspace Publication or a Member app, opens for no one now.
    if (
      !row ||
      row.audience === "workspace" ||
      (row.active !== 1 && !pendingActivation) ||
      !storage.workspaces.isOwnedBy(auth.workspaceId, String(row.owner_user_id))
    )
      throw notFound();
    const bytes = storage.getBlob(auth.workspaceId, String(row.manifest_sha256));
    if (!bytes || bytes.byteLength > limits.maxMetadataBytes || hash(bytes) !== row.manifest_sha256)
      throw notFound();
    const candidate = parseAppPublicationCandidate(
      JSON.parse(Buffer.from(bytes).toString("utf8")),
      limits,
    );
    if (row.canvas_reference !== null || auth.canvas) {
      const { workspaceId, userId, grantId, canvas } = auth;
      if (
        !grantId ||
        !canvas ||
        canvas.reference !== row.canvas_reference ||
        accountIsFenced(storage, userId) ||
        accountIsFenced(storage, String(row.owner_user_id)) ||
        grantId !== row.grant_id ||
        !auth.launch ||
        activating ||
        row.active !== 1 ||
        userId === row.owner_user_id
      )
        throw notFound();
      const {
        result: { share, grant },
        access,
      } = namedGrant(workspaceId, grantId, userId);
      const source = canvasAppSource(storage, workspaceId, canvas.reference);
      if (
        share.shareId !== row.share_id ||
        share.granterUserId !== row.owner_user_id ||
        grant.generation !== row.grant_generation ||
        grant.parentGrantId !== null ||
        canvasShareOf(storage, share.shareId)?.part !== "canvas" ||
        source.root !== candidate.appRoot ||
        canvasPublicationId(
          { workspaceId, ownerUserId: share.granterUserId, shareId: share.shareId, grantId },
          canvas.reference,
          String(row.approval_id),
          String(row.manifest_sha256),
        ) !== publicationId
      )
        throw notFound();
      const tokens = canvasAppGrants(storage, workspaceId, grantId, userId, candidate);
      const bindings = candidate.capabilities.map((cap) => {
        if (cap.kind !== "dataset") throw notFound();
        return requireDatasetLiveAndBound(workspaceId, cap.datasetId, publicationId);
      });
      const authority = named(workspaceId, grantId, userId);
      const authorityRevision = Number(row.authority_revision);
      const recipient = launched(auth, {
        ...authority,
        operationCeiling: { grantedOnly: true, readOnlyOnly: access !== "edit" },
        authorityToken: hash(
          JSON.stringify([
            authority.authorityToken,
            canvas.sessionId,
            publicationId,
            authorityRevision,
            source.sequence,
            tokens,
            bindings,
          ]),
        ),
      });
      return { candidate, authorityRevision, resolveAuthority: () => recipient };
    }
    if (row.audience === "owner") return ownPublication(auth, publicationId, row, candidate);
    const publicationOwner = {
      workspaceId: auth.workspaceId,
      shareId: String(row.share_id),
      grantId: String(row.grant_id),
      generation: Number(row.grant_generation),
      ownerUserId: String(row.owner_user_id),
    };
    const parsed = requirePublicationGrant(storage, publicationOwner, candidate);
    if (publicationIdOf(publicationOwner, hash(JSON.stringify(candidate))) !== publicationId)
      throw notFound();
    const authorityRevision = Number(row.authority_revision);
    if (auth.userId === row.owner_user_id) {
      const authority = {
        ...owner(auth, auth.workspaceId),
        authorityToken: String(authorityRevision),
      };
      return { candidate, authorityRevision, resolveAuthority: () => authority };
    }
    const authorized = authorizeShareAction({
      storage,
      actorUserId: auth.userId,
      shareId: publicationOwner.shareId,
      action: "read",
    });
    const grantId = auth.grantId ?? (authorized.ok ? authorized.grant.grantId : undefined);
    if (!grantId) throw notFound();
    const authority = named(auth.workspaceId, grantId, auth.userId);
    const recipientGrant = storage.getShareGrant(grantId);
    const namedSelector =
      recipientGrant &&
      effectiveShareSelector(
        // Read at most once, when this selector first judges a path in a canvas.
        () => storage.canvasListFolders(auth.workspaceId),
        parsed,
        recipientGrant.access,
      );
    if (
      !recipientGrant ||
      recipientGrant.shareId !== publicationOwner.shareId ||
      !namedSelector ||
      "kind" in namedSelector ||
      targetVersionId(namedSelector) !== candidate.versionId ||
      visibleSharePath(namedSelector, candidate.appRoot) !== candidate.appRoot
    )
      throw notFound();
    const recipient = {
      ...authority,
      authorityToken: hash(JSON.stringify([authority.authorityToken, row.authority_revision])),
    };
    return { candidate, authorityRevision, resolveAuthority: () => recipient };
  }
  // An app the owner approved on their own computer, over a Collection this
  // server holds. It runs as itself here, for the owner alone. Null for an id
  // that names no such app.
  function localApp(auth: Extract<AppBackendAuth, { kind: "named" }>, appId: string) {
    const row = storage.db
      .prepare(
        "SELECT candidate,authority_revision,owner_user_id FROM sync_relay_local_dataset_apps WHERE workspace_id=? AND app_id=?",
      )
      .get(auth.workspaceId, appId);
    // A withdrawn app keeps its row with no app in it.
    if (!row || row.candidate === "") return null;
    if (auth.grantId || row.owner_user_id !== auth.userId) throw notFound();
    const authority = owner(auth, auth.workspaceId);
    return {
      candidate: parseAppPublicationCandidate(JSON.parse(String(row.candidate)), limits),
      authorityRevision: Number(row.authority_revision),
      authority: {
        ...authority,
        // The key the owner's computer gave the app's changes, so a retry of one made there before its Collection
        // came here finds it.
        principalKey: `${authority.principalKey}:app:${appId}`,
        authorityToken: `local:${String(row.authority_revision)}`,
        ...(auth.agent ? { agent: auth.agent } : {}),
      },
    };
  }
  // In memory, on this server's clock: a restart allows one more grace period.
  const missingSince = new Map<string, number>();
  function requireCollectionFile(workspaceId: string, datasetId: string): void {
    const key = JSON.stringify([workspaceId, datasetId]),
      now = nowMs();
    if (collectionFilePresent(storage, workspaceId, datasetId, now)) {
      missingSince.delete(key);
      return;
    }
    const since = missingSince.get(key);
    if (since !== undefined) {
      if (now - since >= COLLECTION_MISSING_GRACE_MS) throw relayError("app_collection_missing");
      return;
    }
    if (missingSince.size >= 1024) missingSince.delete(missingSince.keys().next().value!);
    missingSince.set(key, now);
  }
  function datasetRevision(workspaceId: string, datasetId: string): number {
    const head = storage.db
      .prepare("SELECT revision FROM dohc_dataset_journals WHERE workspace_id=? AND dataset_id=?")
      .get(workspaceId, datasetId);
    return head ? Number(head.revision) : 0;
  }
  const verifiedCapabilities = new WeakMap<DatasetRevision, Map<string, AppDatasetCapability>>();
  function capability(
    candidate: AppPublicationCandidate,
    workspaceId: string,
    datasetId: string,
  ): AppDatasetCapability {
    const requested = candidate.capabilities.find(
      (value) => value.kind === "dataset" && value.datasetId === datasetId,
    );
    if (!requested || requested.kind !== "dataset") throw notFound();
    let revision;
    try {
      revision = resolveCompatibleDatasetRevision(
        storage.db,
        { workspaceId, datasetId },
        requested,
      );
    } catch (error) {
      if (error instanceof DatasetHostError && error.code === "not_authorized") throw notFound();
      throw error;
    }
    let verified = verifiedCapabilities.get(revision);
    if (!verified) verifiedCapabilities.set(revision, (verified = new Map()));
    const key = JSON.stringify(requested);
    const hit = verified.get(key);
    if (hit) return hit;
    const result = frozen(verifyAppDatasetCapability(requested, revision, generatedRevision));
    if (verified.size >= 64) verified.delete(verified.keys().next().value!);
    verified.set(key, result);
    return result;
  }
  function isActiveRevision(
    scope: { workspaceId: string; datasetId: string },
    hash: string,
  ): boolean {
    const head = storage.db
      .prepare(
        "SELECT active,approved_revision_hash FROM dohc_dataset_journals WHERE workspace_id=? AND dataset_id=?",
      )
      .get(scope.workspaceId, scope.datasetId);
    return head?.active === 1 && head.approved_revision_hash === hash;
  }
  function requireDatasetActiveForApproval(workspaceId: string, datasetId: string): void {
    const head = storage.db
      .prepare("SELECT active FROM dohc_dataset_journals WHERE workspace_id=? AND dataset_id=?")
      .get(workspaceId, datasetId);
    if (!head || head.active !== 1)
      throw new DatasetHostError(
        "conflict",
        "This Collection is not active on this server. Activate or restore it before approving the app.",
      );
    const state = storage.db
      .prepare("SELECT archived FROM dohc_dataset_lifecycle WHERE workspace_id=? AND dataset_id=?")
      .get(workspaceId, datasetId);
    if (state?.archived === 1)
      throw new DatasetHostError(
        "conflict",
        "This Collection is archived. Restore it before approving the app.",
      );
  }
  function requireDatasetLiveAndBound(workspaceId: string, datasetId: string, appId: string) {
    const binding = storage.db
      .prepare(
        `SELECT b.token, j.host_epoch, COALESCE(l.generation,0) AS lifecycle
         FROM dohc_dataset_bindings b JOIN dohc_dataset_journals j USING(workspace_id,dataset_id)
         LEFT JOIN dohc_dataset_lifecycle l USING(workspace_id,dataset_id)
         WHERE b.workspace_id=? AND b.dataset_id=? AND b.app_id=? AND j.active=1 AND COALESCE(l.archived,0)=0`,
      )
      .get(workspaceId, datasetId, appId);
    if (!binding) throw notFound();
    return binding;
  }
  function bindingOf(
    candidate: AppPublicationCandidate,
    workspaceId: string,
    datasetId: string,
    appId: string,
  ) {
    requireCollectionFile(workspaceId, datasetId);
    const {
      operations: _operations,
      name: _name,
      alias: _alias,
      ...binding
    } = capability(candidate, workspaceId, datasetId);
    return { datasetId, appId, binding };
  }
  type VerifiedManifest = { candidate: AppPublicationCandidate; manifestHash: string };
  const verifiedManifests = new WeakMap<AppBackendAuth, Map<string, VerifiedManifest>>();
  function loadAppPublication(auth: AppBackendAuth, publicationId: string, activating = false) {
    if (auth.kind === "link") {
      let manifests = verifiedManifests.get(auth);
      if (!manifests) verifiedManifests.set(auth, (manifests = new Map()));
      const published = requireLinkAppPublication(
        storage,
        { ...auth, publicationId, limits, publicEditRelease, nowMs: nowMs() },
        manifests.get(publicationId),
      );
      const { candidate, manifestHash } = published;
      manifests.set(publicationId, { candidate, manifestHash });
      return {
        workspaceId: published.workspaceId,
        candidate: published.candidate,
        authorityRevision: published.result.descriptor.authorityRevision,
        local: false,
        replaced: false,
        resolveAuthority(datasetId?: string): DatasetAuthority {
          if (linkWriteRefusal(published.enrollment)) throw notFound();
          // A signed-in visitor is their own principal, so two people on one browser never share receipts. Only an app
          // that lets visitors sign in learns who signed in.
          const appUserId = published.candidate.signIn ? auth.appUserId : undefined;
          const principal = appUserId
            ? `${auth.profileTokenHash}:${appUserId}`
            : auth.profileTokenHash;
          return {
            caller: {
              kind: "link",
              grantId: published.result.grantId,
              principalId: `dataset_${hash(JSON.stringify([published.workspaceId, datasetId, published.result.grantId, principal]))}`,
              ...(appUserId ? { appUserId } : {}),
            },
            principalKey: datasetPrincipalKey(
              published.workspaceId,
              published.result.grantId,
              principal,
            ),
            authorityToken: hash(
              JSON.stringify([
                published.result.generation,
                published.result.descriptor.authorityRevision,
              ]),
            ),
          };
        },
      };
    }
    const own = localApp(auth, publicationId);
    const published = own
      ? { ...own, resolveAuthority: (_datasetId?: string) => own.authority }
      : namedPublication(auth, publicationId, activating);
    return {
      workspaceId: auth.workspaceId,
      candidate: published.candidate,
      authorityRevision: published.authorityRevision,
      local: own !== null,
      replaced: "replaced" in published && Boolean(published.replaced),
      resolveAuthority: published.resolveAuthority,
    };
  }
  function app(auth: AppBackendAuth, workspaceId: string, datasetId: string, appId: string) {
    current();
    const loaded = loadAppPublication(auth, appId);
    if (loaded.workspaceId !== workspaceId) throw notFound();
    const authority = loaded.resolveAuthority(datasetId);
    const verified = capability(loaded.candidate, workspaceId, datasetId);
    requireCollectionFile(workspaceId, datasetId);
    if (loaded.candidate.capabilities.length > 1) {
      for (const bound of loaded.candidate.capabilities) {
        if (bound.kind !== "dataset") throw notFound();
        if (bound.datasetId !== datasetId) {
          loaded.resolveAuthority(bound.datasetId);
          capability(loaded.candidate, workspaceId, bound.datasetId);
          requireCollectionFile(workspaceId, bound.datasetId);
        }
        if (loaded.local) requireDatasetLiveAndBound(workspaceId, bound.datasetId, appId);
      }
    }
    return { capability: verified, authority: { ...authority, appId } };
  }
  function resolveAuthority(
    auth: AppBackendAuth,
    request: { workspaceId: string; datasetId?: string; access: DatasetAccess },
  ): DatasetAuthority {
    current();
    const automation = automationAuthority.resolve(auth, request.workspaceId, request.access.kind);
    if (automation !== null) return automation;
    const webhook = webhooks.resolve(
      auth,
      request.workspaceId,
      request.datasetId,
      request.access.kind,
    );
    if (webhook !== null) return webhook;
    if (request.access.kind === "app") {
      if (!request.datasetId) throw notFound();
      return app(auth, request.workspaceId, request.datasetId, request.access.appId).authority;
    }
    if (auth.kind !== "named" || auth.workspaceId !== request.workspaceId) throw notFound();
    if (storage.workspaces.isOwnedBy(auth.workspaceId, auth.userId))
      return auth.agent
        ? { ...owner(auth, auth.workspaceId), agent: auth.agent }
        : owner(auth, auth.workspaceId);
    if (!auth.grantId || auth.agent) throw notFound();
    return launched(auth, named(auth.workspaceId, auth.grantId, auth.userId));
  }
  function publication(
    auth: AppBackendAuth,
    publicationId: string,
    _reviewing = false,
    activating = false,
  ) {
    current();
    const loaded = loadAppPublication(auth, publicationId, activating);
    const requested = loaded.candidate.capabilities.filter(
      (value): value is AppDatasetCapability => value.kind === "dataset",
    );
    if (requested.length === 0) return null;
    const authorities: DatasetAuthority[] = [];
    const capabilities: AppDatasetCapability[] = [];
    for (const cap of requested) {
      authorities.push(loaded.resolveAuthority(cap.datasetId));
      capabilities.push(capability(loaded.candidate, loaded.workspaceId, cap.datasetId));
      requireCollectionFile(loaded.workspaceId, cap.datasetId);
      if ((loaded.local && requested.length > 1) || loaded.replaced)
        requireDatasetLiveAndBound(loaded.workspaceId, cap.datasetId, publicationId);
    }
    return {
      workspaceId: loaded.workspaceId,
      datasetId: capabilities.length === 1 ? capabilities[0]!.datasetId : null,
      authorityRevision: loaded.authorityRevision,
      capability: capabilities.length === 1 ? capabilities[0]! : null,
      capabilities,
      authority: { ...authorities[0]!, appId: publicationId },
      candidate: loaded.candidate,
      /** An app the owner approved on their own computer. */
      local: loaded.local,
    };
  }
  // An app that calls outside services, for a caller who can still open it.
  function externalPublication(auth: AppBackendAuth, publicationId: string) {
    current();
    const loaded = loadAppPublication(auth, publicationId);
    if (!loaded.candidate.external) throw notFound();
    publication(auth, publicationId);
    return {
      workspaceId: loaded.workspaceId,
      local: loaded.local,
      authorityRevision: loaded.authorityRevision,
      external: loaded.candidate.external,
      caller: loaded.resolveAuthority().caller,
    };
  }
  // The app whose files a named caller may load: a dataset app, or a publication that requests nothing in the
  // workspace and so has no dataset. Null for any other app.
  function servedPublication(
    auth: AppBackendAuth,
    publicationId: string,
    reviewing = false,
    activating = false,
  ) {
    const dataset = publication(auth, publicationId, reviewing, activating);
    if (dataset || auth.kind !== "named") return dataset;
    const published = namedPublication(auth, publicationId, activating);
    if (published.candidate.capabilities.length) return null;
    return {
      workspaceId: auth.workspaceId,
      datasetId: null,
      authorityRevision: published.authorityRevision,
      capability: null,
      capabilities: [] as AppDatasetCapability[],
      authority: published.resolveAuthority(),
      candidate: published.candidate,
      local: false,
    };
  }
  try {
    const recoveryDirectory = join(options.directory, "recovery");
    await mkdir(recoveryDirectory, { recursive: true });
    const fileRefs = `SELECT 1 FROM sync_relay_dataset_files WHERE workspace_id=? AND json_extract(metadata,'$.sha256')=?
      UNION ALL SELECT 1 FROM sync_relay_dataset_import_files WHERE workspace_id=? AND json_extract(metadata,'$.sha256')=? LIMIT 1`;
    const blobs = createDatasetBlobStore({
      root: options.blobDirectory,
      referenced: (workspaceId, sha256) =>
        storage.db.prepare(fileRefs).get(workspaceId, sha256, workspaceId, sha256) !== undefined,
      workspaces: () =>
        storage.db
          .prepare(
            "SELECT workspace_id FROM sync_relay_dataset_files UNION SELECT workspace_id FROM sync_relay_dataset_import_files",
          )
          .all()
          .map((row) => String(row.workspace_id)),
      busy: () => storage.db.isTransaction === true,
    });
    const collectFiles = (workspaceId: string) =>
      setImmediate(() =>
        blobs.collect(workspaceId).catch((error: unknown) => {
          console.warn("dataset_blob_collect_deferred", (error as Error).message);
        }),
      );
    const files = createDatasetFiles(storage, account, nowMs, blobs);
    const attempts = createDatasetAttempts({
      db: storage.db,
      transaction,
      account(scope, bytes) {
        account(scope.workspaceId, scope.datasetId, bytes);
      },
    });
    const recoveryFiles = createDatasetRecoveryFiles(
      storage,
      (scope, bytes) => account(scope.workspaceId, scope.datasetId, bytes),
      current,
      blobs,
    );
    for (const table of ["sync_relay_dataset_files", "sync_relay_dataset_import_files"])
      await moveInlineDatasetFiles(storage.db, table, blobs, (work) => storage.tx(work));
    createRecoveryInstaller({ db: storage.db, transaction, journal });
    // An import that ended without its Collection leaves an empty usage row, which would refuse creating the Collection here.
    const dropEmptyUsage = (workspaceId: string, datasetId: string) =>
      storage.tx(() => {
        storage.db
          .prepare(`DELETE FROM sync_relay_dataset_usage WHERE workspace_id=? AND dataset_id=? AND storage_bytes=0
        AND NOT EXISTS(SELECT 1 FROM dohc_dataset_catalog WHERE workspace_id=? AND dataset_id=?)
        AND NOT EXISTS(SELECT 1 FROM dohc_dataset_imports WHERE workspace_id=? AND dataset_id=?)`)
          .run(workspaceId, datasetId, workspaceId, datasetId, workspaceId, datasetId);
      });
    if (options.startupExclusive) {
      // An import the relay left when it stopped blocks every retry. This process holds the
      // deployment writer lock and has no host to serve requests yet, so no import is running.
      const stopped = createRecoveryInstaller<undefined>({
        db: storage.db,
        transaction,
        journal,
        account(_context, allocation) {
          account(allocation.workspaceId, allocation.datasetId, allocation.bytes);
        },
        discardAttachments(_context, input) {
          return recoveryFiles.discard(input);
        },
      });
      for (;;) {
        const row = storage.db
          .prepare(
            "SELECT import_id,workspace_id,dataset_id FROM dohc_dataset_imports WHERE phase NOT IN ('installed','claimed') LIMIT 1",
          )
          .get();
        if (!row) break;
        const workspaceId = String(row.workspace_id),
          datasetId = String(row.dataset_id);
        await stopped.discard(undefined, {
          workspaceId,
          datasetId,
          transferId: String(row.import_id),
          authorize: current,
        });
        dropEmptyUsage(workspaceId, datasetId);
      }
      let stageCursor: string | undefined;
      do {
        stageCursor = journal.reclaimCheckpointStages({
          after: stageCursor,
          authorize: current,
          retain: (stage) =>
            Boolean(
              storage.db
                .prepare("SELECT 1 FROM dohc_dataset_import_checkpoints WHERE stage_id=?")
                .get(stage.stageId),
            ),
          account: (allocation) =>
            account(allocation.scope.workspaceId, allocation.scope.datasetId, allocation.bytes),
        }).after;
        if (stageCursor) await new Promise<void>((resolve) => setImmediate(resolve));
      } while (stageCursor);
      // No upload or import runs yet, so temp files and bytes no row names are crash residue.
      await blobs.sweep();
    }
    const host = createDatasetHost<AppBackendAuth>({
      db: storage.db,
      transaction,
      readTransaction,
      journal,
      supervisor,
      resolveAuthority,
      resolveGovernor: governor,
      compileOperations: options.compileOperations,
      isIntakeScope: (scope) => Boolean(storage.workspaces.intake(scope.workspaceId)),
      persistentRuntime: options.runtime,
      recovery: {
        directory: async () => recoveryDirectory,
        limits: { maxTotalBytes: storage.options.workspaceQuotaBytes },
        captureAttachments(auth, key, cursor) {
          owner(auth, key.workspaceId);
          return recoveryFiles.capture(key, cursor);
        },
        openAttachment(auth, key, file) {
          owner(auth, key.workspaceId);
          return recoveryFiles.open(key, file);
        },
        install: {
          account(auth, allocation) {
            owner(auth, allocation.workspaceId);
            storage.db
              .prepare("INSERT OR IGNORE INTO sync_relay_dataset_usage VALUES(?,?,0)")
              .run(allocation.workspaceId, allocation.datasetId);
            account(
              allocation.workspaceId,
              allocation.datasetId,
              allocation.bytes - allocation.capacityDeltaBytes,
            );
          },
          installAttachment(auth, input) {
            owner(auth, input.workspaceId);
            return recoveryFiles.install(input);
          },
          commitAttachments(auth, input) {
            owner(auth, input.workspaceId);
            recoveryFiles.commit(input);
          },
          discardAttachments(auth, input) {
            owner(auth, input.workspaceId);
            return recoveryFiles.discard(input);
          },
        },
      },
      // The runtime counts each Collection's size ceiling as used. The server counts the bytes it
      // keeps, so a new Collection costs only its records and rules.
      accountCreation(_auth, allocation) {
        account(
          allocation.workspaceId,
          allocation.datasetId,
          allocation.bytes - allocation.capacityBytes,
          true,
        );
      },
      accountMigration(_auth, allocation) {
        account(
          allocation.workspaceId,
          allocation.datasetId,
          allocation.bytes - allocation.capacityDeltaBytes,
        );
      },
      accountCheckpointStage(_auth, allocation) {
        account(allocation.scope.workspaceId, allocation.scope.datasetId, allocation.bytes);
      },
      accountMetadata(_auth, { workspaceId, datasetId, bytes, archiving }) {
        // An owner with no room left archives a Collection before deleting it to make some.
        account(workspaceId, datasetId, bytes, false, archiving && (() => {}));
      },
      wakeAutomations(scope, failed) {
        for (const wake of automationListeners) wake(scope.workspaceId, failed);
      },
      accountAutomations(allocation) {
        account(allocation.workspaceId, allocation.datasetId, allocation.bytes);
      },
      deleteResources(_auth, key) {
        // The usage row's delete cascades to file rows; their bytes go once the transaction ends.
        collectFiles(key.workspaceId);
        const unbindSiblings = (appId: string) => {
          const siblingBindings = storage.db
            .prepare(
              "SELECT dataset_id, binding_json FROM dohc_dataset_bindings WHERE workspace_id=? AND app_id=? AND dataset_id<>?",
            )
            .all(key.workspaceId, appId, key.datasetId) as Array<{
            dataset_id: string;
            binding_json: string;
          }>;
          for (const sibling of siblingBindings) {
            storage.db
              .prepare(
                "DELETE FROM dohc_dataset_bindings WHERE workspace_id=? AND dataset_id=? AND app_id=?",
              )
              .run(key.workspaceId, sibling.dataset_id, appId);
            account(
              key.workspaceId,
              sibling.dataset_id,
              -(Buffer.byteLength(sibling.binding_json) + Buffer.byteLength(appId) + 256),
            );
          }
        };
        for (const row of storage.db
          .prepare(
            `SELECT binding.app_id FROM dohc_dataset_bindings binding JOIN sync_relay_app_publications publication
             ON publication.workspace_id=binding.workspace_id AND publication.publication_id=binding.app_id
             WHERE binding.workspace_id=? AND binding.dataset_id=?`,
          )
          .all(key.workspaceId, key.datasetId))
          unbindSiblings(String(row.app_id));
        const multiRows = storage.db
          .prepare(
            `SELECT app.app_id, app.candidate
             FROM sync_relay_local_dataset_apps app
             WHERE app.workspace_id = ? AND app.dataset_id IS NULL
               AND (
                 EXISTS (
                   SELECT 1 FROM dohc_dataset_bindings binding
                   WHERE binding.workspace_id = app.workspace_id AND binding.dataset_id = ? AND binding.app_id = app.app_id
                 )
                 OR EXISTS (
                   SELECT 1 FROM sync_relay_local_dataset_app_datasets link
                   WHERE link.workspace_id = app.workspace_id AND link.dataset_id = ? AND link.app_id = app.app_id
                 )
               )`,
          )
          .all(key.workspaceId, key.datasetId, key.datasetId) as Array<{
          app_id: string;
          candidate: string;
        }>;
        for (const row of multiRows) {
          unbindSiblings(row.app_id);
          storage.db
            .prepare(
              "DELETE FROM sync_relay_local_dataset_apps WHERE workspace_id=? AND app_id=? AND dataset_id IS NULL",
            )
            .run(key.workspaceId, row.app_id);
          accountWorkspace(
            key.workspaceId,
            -(Buffer.byteLength(row.candidate) + localAppBytes(row.app_id)),
          );
        }
        storage.db
          .prepare("DELETE FROM sync_relay_dataset_usage WHERE workspace_id=? AND dataset_id=?")
          .run(key.workspaceId, key.datasetId);
      },
      operationResources(auth, request) {
        enroll(request.workspaceId, request.datasetId, request.authority);
        const resources = files.resources(request, request.authority, request.input);
        const settle = webhooks.settle(auth);
        // Before the commit counts its bytes, so the delivery's body and the change never count together.
        return settle
          ? {
              ...resources,
              accountAndAttach(allocation) {
                settle();
                resources.accountAndAttach(allocation);
              },
            }
          : resources;
      },
    });
    webhooks = createDatasetWebhooks({
      host,
      storage,
      current,
      nowMs,
      fileMissing(workspaceId, datasetId) {
        try {
          requireCollectionFile(workspaceId, datasetId);
          return false;
        } catch (error) {
          if (error instanceof RelayError && error.code === "app_collection_missing") return true;
          throw error;
        }
      },
    });
    storage.tx(() => {
      storage.db.exec(`DROP TRIGGER IF EXISTS sync_relay_dataset_delete;
      CREATE TRIGGER sync_relay_dataset_delete
      AFTER DELETE ON sync_relay_dataset_usage BEGIN
        DELETE FROM dohc_dataset_bindings WHERE workspace_id=OLD.workspace_id AND dataset_id=OLD.dataset_id;
        DELETE FROM dohc_dataset_data_grants WHERE workspace_id=OLD.workspace_id AND dataset_id=OLD.dataset_id;
        DELETE FROM dohc_dataset_catalog WHERE workspace_id=OLD.workspace_id AND dataset_id=OLD.dataset_id;
        DELETE FROM dohc_dataset_catalog_history WHERE workspace_id=OLD.workspace_id AND dataset_id=OLD.dataset_id;
        DELETE FROM dohc_dataset_lifecycle WHERE workspace_id=OLD.workspace_id AND dataset_id=OLD.dataset_id;
        DELETE FROM dohc_dataset_receipts WHERE workspace_id=OLD.workspace_id AND dataset_id=OLD.dataset_id;
        DELETE FROM dohc_dataset_attempts WHERE workspace_id=OLD.workspace_id AND dataset_id=OLD.dataset_id;
        DELETE FROM dohc_dataset_cancelled_attempts WHERE workspace_id=OLD.workspace_id AND dataset_id=OLD.dataset_id;
        DELETE FROM dohc_dataset_events WHERE workspace_id=OLD.workspace_id AND dataset_id=OLD.dataset_id;
        DELETE FROM dohc_dataset_materializations WHERE workspace_id=OLD.workspace_id AND dataset_id=OLD.dataset_id;
        DELETE FROM dohc_dataset_checkpoint_history WHERE workspace_id=OLD.workspace_id AND dataset_id=OLD.dataset_id;
        DELETE FROM dohc_dataset_checkpoint_times WHERE workspace_id=OLD.workspace_id AND dataset_id=OLD.dataset_id;
        DELETE FROM dohc_dataset_journals WHERE workspace_id=OLD.workspace_id AND dataset_id=OLD.dataset_id;
        DELETE FROM dohc_dataset_checkpoint_chunks WHERE stage_id IN (
          SELECT stage_id FROM dohc_dataset_checkpoints WHERE workspace_id=OLD.workspace_id AND dataset_id=OLD.dataset_id);
        DELETE FROM dohc_dataset_checkpoints WHERE workspace_id=OLD.workspace_id AND dataset_id=OLD.dataset_id;
        DELETE FROM sync_relay_dataset_import_files WHERE workspace_id=OLD.workspace_id AND dataset_id=OLD.dataset_id;
        DELETE FROM dohc_dataset_import_records WHERE import_id IN (SELECT import_id FROM dohc_dataset_imports WHERE workspace_id=OLD.workspace_id AND dataset_id=OLD.dataset_id);
        DELETE FROM dohc_dataset_import_metadata WHERE import_id IN (SELECT import_id FROM dohc_dataset_imports WHERE workspace_id=OLD.workspace_id AND dataset_id=OLD.dataset_id);
        DELETE FROM dohc_dataset_import_checkpoints WHERE import_id IN (SELECT import_id FROM dohc_dataset_imports WHERE workspace_id=OLD.workspace_id AND dataset_id=OLD.dataset_id);
        DELETE FROM dohc_dataset_recovered_permissions WHERE import_id IN (SELECT import_id FROM dohc_dataset_imports WHERE workspace_id=OLD.workspace_id AND dataset_id=OLD.dataset_id);
        DELETE FROM dohc_dataset_imports WHERE workspace_id=OLD.workspace_id AND dataset_id=OLD.dataset_id;
        DELETE FROM dohc_dataset_review_generations WHERE workspace_id=OLD.workspace_id AND dataset_id=OLD.dataset_id;
        DELETE FROM dohc_dataset_automation_subscriptions WHERE workspace_id=OLD.workspace_id AND dataset_id=OLD.dataset_id;
        DELETE FROM dohc_dataset_automation_claims WHERE workspace_id=OLD.workspace_id AND dataset_id=OLD.dataset_id;
        DELETE FROM dohc_dataset_automation_revisions WHERE workspace_id=OLD.workspace_id AND dataset_id=OLD.dataset_id;
        DELETE FROM dohc_dataset_revision_actors WHERE workspace_id=OLD.workspace_id AND dataset_id=OLD.dataset_id;
        DELETE FROM dohc_dataset_approvers WHERE workspace_id=OLD.workspace_id AND dataset_id=OLD.dataset_id;
        DELETE FROM dohc_dataset_automation_presses WHERE workspace_id=OLD.workspace_id AND dataset_id=OLD.dataset_id;
        DELETE FROM dohc_dataset_automation_failure_generations WHERE workspace_id=OLD.workspace_id AND dataset_id=OLD.dataset_id;
        UPDATE sync_relay_workspace_usage SET usage_bytes=usage_bytes-OLD.storage_bytes WHERE workspace_id=OLD.workspace_id;
      END;
      DROP TRIGGER IF EXISTS sync_relay_app_publication_unbind;
      CREATE TRIGGER sync_relay_app_publication_unbind
      AFTER UPDATE OF active ON sync_relay_app_publications WHEN OLD.active=1 AND NEW.active=0 BEGIN
        UPDATE sync_relay_dataset_usage SET storage_bytes=storage_bytes-(
          SELECT length(CAST(b.binding_json AS BLOB))+length(CAST(b.app_id AS BLOB))+256 FROM dohc_dataset_bindings b
          WHERE b.workspace_id=sync_relay_dataset_usage.workspace_id AND b.dataset_id=sync_relay_dataset_usage.dataset_id AND b.app_id=NEW.publication_id)
        WHERE workspace_id=NEW.workspace_id AND dataset_id IN (
          SELECT dataset_id FROM dohc_dataset_bindings WHERE workspace_id=NEW.workspace_id AND app_id=NEW.publication_id);
        UPDATE sync_relay_workspace_usage SET usage_bytes=usage_bytes-(
          SELECT coalesce(sum(length(CAST(binding_json AS BLOB))+length(CAST(app_id AS BLOB))+256),0) FROM dohc_dataset_bindings
          WHERE workspace_id=NEW.workspace_id AND app_id=NEW.publication_id) WHERE workspace_id=NEW.workspace_id;
        DELETE FROM dohc_dataset_bindings WHERE workspace_id=NEW.workspace_id AND app_id=NEW.publication_id;
      END;`);
      // Membership's operations per level, each charged its JSON and 128 bytes. The table goes after the trigger above
      // stops naming it.
      if (
        storage.db
          .prepare("SELECT 1 FROM sqlite_schema WHERE name='dohc_dataset_workspace_defaults'")
          .get()
      )
        storage.db.exec(`UPDATE sync_relay_dataset_usage SET storage_bytes=storage_bytes-(
            SELECT length(CAST(d.defaults_json AS BLOB))+128 FROM dohc_dataset_workspace_defaults d
            WHERE d.workspace_id=sync_relay_dataset_usage.workspace_id AND d.dataset_id=sync_relay_dataset_usage.dataset_id)
          WHERE (workspace_id,dataset_id) IN (SELECT workspace_id,dataset_id FROM dohc_dataset_workspace_defaults);
          UPDATE sync_relay_workspace_usage SET usage_bytes=usage_bytes-(
            SELECT sum(length(CAST(d.defaults_json AS BLOB))+128) FROM dohc_dataset_workspace_defaults d
            WHERE d.workspace_id=sync_relay_workspace_usage.workspace_id)
          WHERE workspace_id IN (SELECT workspace_id FROM dohc_dataset_workspace_defaults);
          DROP TABLE dohc_dataset_workspace_defaults;`);
    });
    // This is an eligibility hint only. Code alongside a completed read can affect its answer,
    // so a mixed revision also needs an independent check of the exact approved projection.
    const recordReads = new Map<string, ReadonlySet<string>>();
    function ownerRecordReads(
      auth: AppBackendAuth,
      key: { workspaceId: string; datasetId: string },
      revisionSha256: string,
    ): ReadonlySet<string> | undefined {
      if (
        auth.kind !== "named" ||
        auth.grantId !== undefined ||
        auth.agent ||
        !storage.workspaces.isOwnedBy(key.workspaceId, auth.userId)
      )
        return;
      const { revision, operationSource, schemaSql, active } = host.approvedArtifacts(auth, key);
      if (!active || revision.revisionSha256 !== revisionSha256) return;
      const cached = recordReads.get(revisionSha256);
      if (cached) return cached;
      const { definition } = revision;
      const generated = generatedRevision(revision);
      const completed =
        !generated &&
        definition.operations.some((op) => op.kind === "action") &&
        hash(operationSource) === revision.operationsSha256 &&
        hash(schemaSql) === revision.schemaSha256 &&
        ownDatasetOperations(operationSource) !== operationSource
          ? dohcDatasetOperations({ definition, operationSource, schemaSql })
          : undefined;
      const reads = new Set(
        definition.operations
          .filter((op) => op.kind === "read" && (generated || completed?.has(op.name)))
          .map((op) => op.operationId),
      );
      if (recordReads.size >= 64) recordReads.delete(recordReads.keys().next().value!);
      recordReads.set(revisionSha256, reads);
      return reads;
    }
    storage.workReferenceDatasetAccess = async (input) => {
      try {
        current();
        const auth: AppBackendAuth = input.linkAuth ?? {
          kind: "named",
          workspaceId: input.workspaceId,
          userId: input.userId!,
          grantId: input.grantId,
        };
        const key = { workspaceId: input.workspaceId, datasetId: input.target.datasetId };
        let request: Parameters<typeof host.authorize>[1] | undefined;
        let primaryKeyFieldId: string | undefined;
        let usePhoneRead = false;
        if (auth.kind === "named") {
          const description = host.describe(auth, key);
          const table = description.tables.find((table) => table.tableId === input.target.tableId);
          // Existing generated record links can use any keyed read, including a bulk read.
          // A mixed Collection can only prove the row through the phone's displayed read.
          usePhoneRead =
            input.target.kind === "transactionalRecord" &&
            auth.grantId === undefined &&
            description.operations.some((op) => op.kind === "action");
          const operation = usePhoneRead
            ? firstTableRead(description, input.target.tableId)
            : description.operations.find(
                (operation) =>
                  operation.tableId === input.target.tableId &&
                  operation.kind === "read" &&
                  operation.readOnly &&
                  (input.target.kind === "transactionalCollection" ||
                    (!!table?.primaryKeyFieldId &&
                      operation.fieldIds.includes(table.primaryKeyFieldId))),
              );
          if (!table || !operation) return null;
          primaryKeyFieldId = table.primaryKeyFieldId;
          if (
            usePhoneRead &&
            (!primaryKeyFieldId || !operation.fieldIds.includes(primaryKeyFieldId))
          )
            return null;
          request = {
            ...key,
            revision: description.revision,
            revisionSha256: description.revisionSha256,
            operationId: operation.operationId,
          };
        } else {
          const publications = storage.db
            .prepare(
              "SELECT publication_id FROM sync_relay_app_publications WHERE workspace_id=? AND grant_id=? AND active=1 LIMIT 64",
            )
            .all(key.workspaceId, input.grantId!);
          for (const row of publications) {
            try {
              const capability = publication(auth, String(row.publication_id))?.capabilities.find(
                (capability) => capability.datasetId === key.datasetId,
              );
              if (!capability) continue;
              for (const operation of capability.operations.filter(
                (operation) => operation.readOnly,
              )) {
                const candidate = {
                  ...key,
                  revision: capability.revision,
                  revisionSha256: capability.revisionSha256,
                  operationId: operation.operationId,
                  access: { kind: "app" as const, appId: String(row.publication_id) },
                };
                const permitted = host.authorize(auth, candidate);
                if (
                  permitted.operation.kind !== "read" ||
                  permitted.operation.tableId !== input.target.tableId
                )
                  continue;
                const table = permitted.revision.definition.tables.find(
                  (table) => table.tableId === input.target.tableId,
                )!;
                const primary = datasetColumnFields(table).find(
                  (field) => field.sqlColumn === table.primaryKey,
                );
                if (
                  input.target.kind === "transactionalRecord" &&
                  (!primary || !permitted.operation.fieldIds.includes(primary.fieldId))
                )
                  continue;
                request = candidate;
                primaryKeyFieldId = primary?.fieldId;
                break;
              }
              if (request) break;
            } catch {
              continue;
            }
          }
        }
        if (!request) return null;
        const readRequest = request;
        const authorization = host.authorize(auth, readRequest);
        const { revision, operation, authority } = authorization;
        const recordId =
          input.target.kind === "transactionalRecord" ? input.target.recordId : undefined;
        const mixed = recordId !== undefined && !generatedRevision(revision);
        if (
          mixed &&
          (auth.kind !== "named" ||
            input.grantId !== undefined ||
            authority.caller.kind !== "owner" ||
            !usePhoneRead ||
            !ownerRecordReads(auth, key, revision.revisionSha256)?.has(operation.operationId))
        )
          return () => false;
        const admitted = JSON.stringify(authorization);
        const epoch = host.hostEpoch(key);
        const query: AppBackendJson =
          recordId === undefined
            ? { limit: 1 }
            : { limit: 1, filters: [{ fieldId: primaryKeyFieldId!, value: recordId }] };
        const { result, dataRevision } = await host.readOperation(
          auth,
          {
            ...readRequest,
            idempotencyKey: randomUUID(),
            signal: storage.unavailable,
            input: query,
          },
          (result, dataRevision) => ({ result, dataRevision }),
        );
        if (recordId !== undefined && !exactRecord(result, primaryKeyFieldId!, recordId))
          return () => false;
        const valid = () => {
          try {
            current();
            if (JSON.stringify(host.authorize(auth, readRequest)) !== admitted) return false;
            const head = storage.db
              .prepare(
                "SELECT revision,active,approved_revision_hash,host_epoch FROM dohc_dataset_journals WHERE workspace_id=? AND dataset_id=?",
              )
              .get(key.workspaceId, key.datasetId);
            return (
              head?.active === 1 &&
              head.host_epoch === epoch &&
              head.revision === dataRevision &&
              head.approved_revision_hash === revision.revisionSha256
            );
          } catch {
            return false;
          }
        };
        if (mixed) {
          // Run only this same read, without the Collection's other code. Its result never
          // leaves the host and can only veto a row the owner's approved read already returned.
          const table = revision.definition.tables.find((t) => t.tableId === operation.tableId)!;
          const verified = await supervisor.invoke({
            scope: key,
            tables: [table.sqlName],
            restrictTables: true,
            source: generateDatasetOperations({ ...revision.definition, operations: [operation] }),
            operation: operation.name,
            caller: authority.caller,
            callerKey: authority.principalKey,
            input: query,
            idempotencyKey: randomUUID(),
            payloadSha256: hash(
              JSON.stringify([revision.revisionSha256, operation.operationId, query]),
            ),
            readOnly: true,
            signal: storage.unavailable,
            authorize() {
              if (!valid()) throw notFound();
            },
          });
          if (verified.revision !== dataRevision || !isDeepStrictEqual(verified.result, result))
            return () => false;
        }
        return valid;
      } catch {
        return null;
      }
    };
    function approvalInput(
      auth: AppBackendAuth,
      input: { workspaceId: string; candidate: unknown },
    ) {
      owner(auth, input.workspaceId);
      if (auth.kind !== "named" || auth.grantId) throw notFound();
      try {
        return {
          candidate: parseAppPublicationCandidate(input.candidate, limits),
          userId: auth.userId,
        };
      } catch {
        throw badRequest("Invalid app approval.");
      }
    }
    function approveLocalApp(
      auth: AppBackendAuth,
      input: { workspaceId: string; datasetId: string; candidate: unknown },
    ): { publicationId: string; authorityRevision: number } {
      const { candidate, userId } = approvalInput(auth, input);
      if (
        candidate.capabilities.length !== 1 ||
        candidate.capabilities[0]!.kind !== "dataset" ||
        candidate.capabilities[0]!.datasetId !== input.datasetId
      )
        throw badRequest("Invalid app approval.");
      return approveSingleApp(auth, input, candidate, userId);
    }
    function approveSingleApp(
      auth: AppBackendAuth,
      input: { workspaceId: string; datasetId: string },
      candidate: AppPublicationCandidate,
      userId: string,
    ) {
      const {
        operations: _operations,
        name: _name,
        alias: _alias,
        ...binding
      } = capability(candidate, input.workspaceId, input.datasetId);
      const appId = hash(
        JSON.stringify(["dohc-local-dataset-app-v1", input.workspaceId, candidate]),
      );
      const approved = storage.db
        .prepare(
          "SELECT app.authority_revision FROM sync_relay_local_dataset_apps app JOIN dohc_dataset_bindings binding ON binding.workspace_id=app.workspace_id AND binding.dataset_id=app.dataset_id AND binding.app_id=app.app_id WHERE app.workspace_id=? AND app.dataset_id=? AND app.app_id=? AND app.owner_user_id=?",
        )
        .get(input.workspaceId, input.datasetId, appId, userId);
      if (approved) {
        requireDatasetActiveForApproval(input.workspaceId, input.datasetId);
        return { publicationId: appId, authorityRevision: Number(approved.authority_revision) };
      }
      let authorityRevision = 1;
      host.setBinding(
        auth,
        { workspaceId: input.workspaceId, datasetId: input.datasetId, appId, binding },
        () => {
          requireDatasetActiveForApproval(input.workspaceId, input.datasetId);
          const row = storage.db
            .prepare(
              "SELECT authority_revision,candidate FROM sync_relay_local_dataset_apps WHERE workspace_id=? AND app_id=?",
            )
            .get(input.workspaceId, appId);
          authorityRevision = row ? Number(row.authority_revision) + 1 : 1;
          const kept = JSON.stringify(candidate);
          account(
            input.workspaceId,
            input.datasetId,
            Buffer.byteLength(kept) -
              (row ? Buffer.byteLength(String(row.candidate)) : -localAppBytes(appId)),
          );
          storage.db
            .prepare(
              "INSERT INTO sync_relay_local_dataset_apps VALUES(?,?,?,?,?,?) ON CONFLICT(workspace_id,app_id) DO UPDATE SET candidate=excluded.candidate,authority_revision=excluded.authority_revision",
            )
            .run(input.workspaceId, appId, input.datasetId, userId, kept, authorityRevision);
        },
      );
      return { publicationId: appId, authorityRevision };
    }
    function unbindSingleApp(
      auth: AppBackendAuth,
      input: { workspaceId: string; datasetId: string; publicationId: string },
    ): void {
      host.setBinding(auth, { ...input, appId: input.publicationId, binding: null }, () => {
        const scope = [input.workspaceId, input.datasetId, input.publicationId] as const;
        const row = storage.db
          .prepare(
            "SELECT candidate FROM sync_relay_local_dataset_apps WHERE workspace_id=? AND dataset_id=? AND app_id=?",
          )
          .get(...scope);
        if (!row || row.candidate === "") return;
        // The app goes, and its row stays with its revision, so approving it again gives the
        // next one, and a change sent under this approval never runs under that one.
        storage.db
          .prepare(
            "UPDATE sync_relay_local_dataset_apps SET candidate='' WHERE workspace_id=? AND dataset_id=? AND app_id=?",
          )
          .run(...scope);
        account(input.workspaceId, input.datasetId, -Buffer.byteLength(String(row.candidate)));
      });
    }
    function withdrawLocalAppWorkspace(
      auth: AppBackendAuth,
      input: { workspaceId: string; publicationId: string },
    ): void {
      owner(auth, input.workspaceId);
      if (auth.kind !== "named" || auth.grantId) throw notFound();
      const row = storage.db
        .prepare(
          "SELECT dataset_id,candidate,owner_user_id FROM sync_relay_local_dataset_apps WHERE workspace_id=? AND app_id=?",
        )
        .get(input.workspaceId, input.publicationId);
      if (!row || row.owner_user_id !== auth.userId) throw notFound();
      if (row.candidate === "") return;
      if (row.dataset_id !== null) {
        unbindSingleApp(auth, { ...input, datasetId: String(row.dataset_id) });
        return;
      }
      const datasetIds = (
        storage.db
          .prepare(
            "SELECT dataset_id FROM dohc_dataset_bindings WHERE workspace_id=? AND app_id=? ORDER BY dataset_id",
          )
          .all(input.workspaceId, input.publicationId) as Array<{ dataset_id: string }>
      ).map((entry) => entry.dataset_id);
      const clearCandidate = () => {
        const currentRow = storage.db
          .prepare(
            "SELECT candidate FROM sync_relay_local_dataset_apps WHERE workspace_id=? AND app_id=? AND dataset_id IS NULL",
          )
          .get(input.workspaceId, input.publicationId);
        if (!currentRow || currentRow.candidate === "") return;
        storage.db
          .prepare(
            "UPDATE sync_relay_local_dataset_apps SET candidate='' WHERE workspace_id=? AND app_id=? AND dataset_id IS NULL",
          )
          .run(input.workspaceId, input.publicationId);
        accountWorkspace(input.workspaceId, -Buffer.byteLength(String(currentRow.candidate)));
      };
      if (datasetIds.length === 0) {
        storage.tx(clearCandidate);
        return;
      }
      host.setBindings(
        auth,
        {
          workspaceId: input.workspaceId,
          operations: datasetIds.map((id) => ({
            datasetId: id,
            appId: input.publicationId,
            binding: null,
          })),
        },
        clearCandidate,
      );
    }
    return {
      webhooks,
      automations: createDatasetAutomations({
        host,
        storage,
        current,
        authority: automationAuthority,
        generated: generatedRevision,
      }),
      observeAutomationClaims(wake: (workspaceId: string, failed: boolean) => void) {
        automationListeners.add(wake);
        return () => {
          automationListeners.delete(wake);
        };
      },
      offlineAccessFingerprint(auth: Extract<AppBackendAuth, { kind: "named" }>) {
        current();
        if (!auth.grantId) throw notFound();
        const verified = named(auth.workspaceId, auth.grantId, auth.userId);
        const digest = createHash("sha256").update(
          JSON.stringify([
            "named-dataset-copy-v1",
            auth.workspaceId,
            verified.principalKey,
            verified.authorityToken,
            false,
          ]),
        );
        // Stream metadata only: no record counts, source, or other principals' grants enter the response.
        for (const row of storage.db
          .prepare(`SELECT g.dataset_id,g.token,g.grant_json,
          json_extract(c.revision_json,'$.revisionSha256') AS revision,COALESCE(l.generation,0) AS lifecycle
          FROM dohc_dataset_data_grants g JOIN dohc_dataset_catalog c
          ON c.workspace_id=g.workspace_id AND c.dataset_id=g.dataset_id
          LEFT JOIN dohc_dataset_lifecycle l ON l.workspace_id=g.workspace_id AND l.dataset_id=g.dataset_id
          WHERE g.workspace_id=? AND g.principal_key=? ORDER BY g.dataset_id`)
          .all(auth.workspaceId, verified.principalKey))
          digest.update(JSON.stringify(row));
        return digest.digest("hex");
      },
      activate(auth: AppBackendAuth, input: Parameters<typeof host.activate>[1]) {
        return host.activate(auth, {
          ...input,
          signal: liveSignal(input.signal),
        });
      },
      prepareMigration(auth: AppBackendAuth, input: Parameters<typeof host.prepareMigration>[1]) {
        return host.prepareMigration(auth, {
          ...input,
          signal: liveSignal(input.signal),
        });
      },
      approveMigration(auth: AppBackendAuth, input: Parameters<typeof host.approveMigration>[1]) {
        return host.approveMigration(auth, {
          ...input,
          signal: liveSignal(input.signal),
        });
      },
      migrationPreviewPage(
        auth: AppBackendAuth,
        input: Parameters<typeof host.migrationPreviewPage>[1],
      ) {
        return host.migrationPreviewPage(auth, {
          ...input,
          signal: liveSignal(input.signal),
        });
      },
      discardMigration(auth: AppBackendAuth, input: Parameters<typeof host.discardMigration>[1]) {
        return host.discardMigration(auth, {
          ...input,
          signal: liveSignal(input.signal),
        });
      },
      describe: host.describe,
      ownerRecordReads,
      savedCreate: host.savedCreate,
      hostEpoch: host.hostEpoch,
      list: host.list,
      approvedArtifacts: host.approvedArtifacts,
      approval: (auth: AppBackendAuth, scope: { workspaceId: string; datasetId: string }) =>
        approval(scope.workspaceId, host.approval(auth, scope)),
      confirmApproval: (
        auth: AppBackendAuth,
        input: { workspaceId: string; datasetId: string; revisionSha256: string },
      ) => approval(input.workspaceId, host.confirmApproval(auth, input)),
      history: host.history,
      historyRevision: host.historyRevision,
      publication,
      servedPublication,
      externalPublication,
      /** The revisions of a published app's Collections that the caller can run one of its reads on now. */
      appEventRevisions(auth: AppBackendAuth, publicationId: string, authorityRevision: number) {
        const published = publication(auth, publicationId);
        if (!published || published.local || published.authorityRevision !== authorityRevision)
          throw notFound();
        const { workspaceId } = published;
        const readable = (cap: AppDatasetCapability) =>
          cap.operations.some((operation) => {
            if (!operation.readOnly) return false;
            try {
              host.authorize(auth, {
                workspaceId,
                datasetId: cap.datasetId,
                revision: cap.revision,
                revisionSha256: cap.revisionSha256,
                operationId: operation.operationId,
                access: { kind: "app", appId: publicationId },
              });
              return true;
            } catch (error) {
              if (error instanceof DatasetHostError) return false;
              if (error instanceof RelayError && error.code === "not_found") return false;
              throw error;
            }
          });
        const collections = published.capabilities.filter(readable).map((cap) => ({
          dataset: cap.alias ?? "",
          datasetId: cap.datasetId,
          revision: datasetRevision(workspaceId, cap.datasetId),
        }));
        const caller = published.authority.caller;
        const actor =
          auth.kind === "named"
            ? `named:${workspaceId}:${auth.userId}`
            : caller.kind === "link"
              ? `link:${caller.grantId}`
              : null;
        if (!actor || !collections.length) throw notFound();
        return { workspaceId, actor, collections };
      },
      datasetRevision,
      authorize: host.authorize,
      requireCollectionFile,
      lifecycle: host.lifecycle,
      archiveDataset: host.archiveDataset,
      restoreDataset: host.restoreDataset,
      deletePreview: host.deletePreview,
      deleteDataset: host.deleteDataset,
      deletionStatus: host.deletionStatus,
      trace: host.trace,
      pendingAttempts: host.pendingAttempts,
      reconcileAttempt: host.reconcileAttempt,
      cancelAttempt: host.cancelAttempt,
      exportRecovery: host.exportRecovery,
      recoveryImportStatus: host.recoveryStatus,
      async importRecovery(auth: AppBackendAuth, input: Parameters<typeof host.importRecovery>[1]) {
        try {
          return await host.importRecovery(auth, input);
        } finally {
          if (!storage.unavailable.aborted) dropEmptyUsage(input.workspaceId, input.datasetId);
        }
      },
      replicaCapture: host.replicaCapture,
      collectionFilePresent: (scope: { workspaceId: string; datasetId: string }) =>
        collectionFilePresent(storage, scope.workspaceId, scope.datasetId, nowMs()),
      replicaPage: host.replicaPage,
      replicaBlob: host.replicaBlob,
      invoke(auth: AppBackendAuth, input: Parameters<typeof host.invoke>[1]) {
        return host.invoke(auth, {
          ...input,
          signal: liveSignal(input.signal),
        });
      },
      invokeMany(auth: AppBackendAuth, input: Parameters<typeof host.invokeMany>[1]) {
        return host.invokeMany(auth, {
          ...input,
          signal: liveSignal(input.signal),
        });
      },
      attempt(
        auth: AppBackendAuth,
        publicationId: string,
        input: {
          authorityRevision: number;
          operation: string;
          dataset?: string;
          request: DatasetAttemptRequest;
        },
        signal?: AbortSignal,
      ) {
        const published = publication(auth, publicationId);
        if (!published || published.authorityRevision !== input.authorityRevision) throw notFound();
        const capability = resolveTargetCapability(published.capabilities, input.dataset);
        const { workspaceId } = published;
        const datasetId = capability.datasetId;
        const operation = capability.operations.find((value) => value.name === input.operation);
        if (!operation || operation.readOnly) throw notFound();
        const scope = {
          workspaceId,
          datasetId,
          revision: capability.revision,
          revisionSha256: capability.revisionSha256,
          operationId: operation.operationId,
          access: { kind: "app" as const, appId: publicationId },
        };
        const captured = host.authorize(auth, scope);
        return attempts.request(
          { ...scope, appId: publicationId, principalKey: captured.authority.principalKey },
          input.request,
          () => {
            signal?.throwIfAborted();
            current();
            const latest = publication(auth, publicationId);
            if (
              !latest ||
              latest.authorityRevision !== input.authorityRevision ||
              JSON.stringify(host.authorize(auth, scope).authority) !==
                JSON.stringify(captured.authority)
            )
              throw notFound();
            if (!isActiveRevision(scope, host.authorize(auth, scope).revision.revisionSha256))
              throw notFound();
          },
          { includePriorCommitted: Boolean(storage.workspaces.intake(workspaceId)) },
        );
      },
      /**
       * Authorizes an app's upload and checks its declared size, before any
       * byte arrives. `check` authorizes again, for each chunk.
       */
      upload(
        auth: AppBackendAuth,
        publicationId: string,
        input: AppBackendBinaryUploadMeta,
        signal?: AbortSignal,
      ) {
        const published = publication(auth, publicationId);
        if (!published || published.authorityRevision !== input.authorityRevision) throw notFound();
        const capability = resolveTargetCapability(published.capabilities, input.dataset);
        const { workspaceId } = published;
        const datasetId = capability.datasetId;
        const scope = {
          workspaceId,
          datasetId,
          revision: capability.revision,
          revisionSha256: capability.revisionSha256,
          access: { kind: "app" as const, appId: publicationId },
        };
        let permitted: ReturnType<typeof host.authorize> | undefined;
        for (const operation of capability.operations.filter((operation) => !operation.readOnly)) {
          try {
            permitted = host.authorize(auth, { ...scope, operationId: operation.operationId });
            break;
          } catch (error) {
            if (!(error instanceof DatasetHostError) || error.code !== "not_authorized")
              throw error;
          }
        }
        if (!permitted) throw notFound();
        const captured = permitted;
        const { dataset: _dataset, authorityRevision: _revision, ...meta } = input;
        files.admitUpload(scope, captured.authority, meta.byteLength, meta.idempotencyKey);
        const check = () => {
          signal?.throwIfAborted();
          current();
          const checked = host.authorize(auth, {
            ...scope,
            operationId: captured.operation.operationId,
          });
          if (JSON.stringify(checked.authority) !== JSON.stringify(captured.authority))
            throw notFound();
          if (!isActiveRevision(scope, checked.revision.revisionSha256)) throw notFound();
        };
        return {
          check,
          // A link caller joins only once the route has admitted the upload.
          write: (bytes: AsyncIterable<Uint8Array>) => {
            enroll(workspaceId, datasetId, captured.authority);
            return files.upload(scope, captured.authority, meta, bytes, check);
          },
        };
      },
      /** Like `upload`, for the workspace owner's own Collection upload. */
      ownerUpload(
        auth: AppBackendAuth,
        input: DatasetUploadMeta & {
          workspaceId: string;
          datasetId: string;
          revision: number;
          revisionSha256: string;
        },
        signal?: AbortSignal,
      ) {
        const scope = { workspaceId: input.workspaceId, datasetId: input.datasetId };
        const authorize = () => {
          signal?.throwIfAborted();
          const authority = owner(auth, input.workspaceId);
          const description = host.describe(auth, scope);
          if (
            !isActiveRevision(scope, input.revisionSha256) ||
            description.revision !== input.revision ||
            description.revisionSha256 !== input.revisionSha256
          )
            throw new DatasetHostError(
              "conflict",
              "Dataset revision is stale. Reload it before uploading.",
            );
          return authority;
        };
        const authority = authorize();
        files.admitUpload(scope, authority, input.byteLength, input.idempotencyKey);
        return {
          check: () => {
            authorize();
          },
          write: (bytes: AsyncIterable<Uint8Array> | Iterable<Uint8Array>) =>
            files.upload(scope, authority, input, bytes, authorize),
        };
      },
      /** Like `upload`, for a person's upload through their Collection access. */
      dataUpload(
        auth: AppBackendAuth,
        input: DatasetUploadMeta & {
          workspaceId: string;
          datasetId: string;
          revision: number;
          revisionSha256: string;
          fieldId: string;
        },
        signal?: AbortSignal,
      ) {
        const scope = { workspaceId: input.workspaceId, datasetId: input.datasetId };
        const description = host.describe(auth, scope);
        const operation = description.operations.find(
          (operation) => !operation.readOnly && operation.fieldIds.includes(input.fieldId),
        );
        const field = description.tables
          .find((table) => table.tableId === operation?.tableId)
          ?.fields.find((field) => field.fieldId === input.fieldId);
        if (!operation || field?.type !== "attachment") throw notFound();
        const request = {
          ...scope,
          revision: input.revision,
          revisionSha256: input.revisionSha256,
          operationId: operation.operationId,
        };
        const admitted = host.authorize(auth, request);
        files.admitUpload(scope, admitted.authority, input.byteLength, input.idempotencyKey);
        const check = () => {
          signal?.throwIfAborted();
          current();
          if (
            JSON.stringify(host.authorize(auth, request).authority) !==
            JSON.stringify(admitted.authority)
          )
            throw notFound();
          if (!isActiveRevision(scope, host.authorize(auth, request).revision.revisionSha256))
            throw notFound();
        };
        return {
          check,
          write: (bytes: AsyncIterable<Uint8Array> | Iterable<Uint8Array>) =>
            files.upload(scope, admitted.authority, input, bytes, check),
        };
      },
      dataReadFile(
        auth: AppBackendAuth,
        input: {
          workspaceId: string;
          datasetId: string;
          revision: number;
          revisionSha256: string;
          fileId: string;
          fieldId: string;
          operationId: string;
          input: AppBackendJson;
        },
        signal?: AbortSignal,
      ) {
        const admitted = host.authorize(auth, input),
          operation = admitted.operation;
        const field = admitted.revision.definition.tables
          .find((table) => table.tableId === operation.tableId)
          ?.fields.find((field) => field.fieldId === input.fieldId);
        if (
          !operation.readOnly ||
          !operation.fieldIds.includes(input.fieldId) ||
          field?.type !== "attachment"
        )
          throw notFound();
        // Access as the read found it, checked again before each chunk leaves.
        const permitted = () => {
          current();
          if (
            JSON.stringify(host.authorize(auth, input).authority) !==
            JSON.stringify(admitted.authority)
          )
            throw notFound();
        };
        let opened: ReturnType<typeof files.openAttached> | undefined;
        const read = host.readOperation(
          auth,
          {
            ...input,
            idempotencyKey: randomUUID(),
            signal: liveSignal(signal),
          },
          (result) => {
            if (!datasetReferenceReadContainsRecord(result, input.fieldId, input.fileId))
              throw notFound();
            return (opened = files.openAttached(input, input.fileId, { fileId: input.fileId }));
          },
        );
        return read.then(
          (file) => ({ ...file, permitted }),
          async (error: unknown) => {
            await opened?.bytes.return?.();
            throw error;
          },
        );
      },
      ownerReadFile(
        auth: AppBackendAuth,
        input: {
          workspaceId: string;
          datasetId: string;
          revision: number;
          revisionSha256: string;
          fileId: string;
        },
        signal?: AbortSignal,
      ) {
        return storage.tx(() => {
          owner(auth, input.workspaceId);
          signal?.throwIfAborted();
          const description = host.describe(auth, input);
          if (
            description.revision !== input.revision ||
            description.revisionSha256 !== input.revisionSha256
          )
            throw new DatasetHostError(
              "conflict",
              "Dataset revision is stale. Reload it before reading.",
            );
          return files.openOwner(input, input.fileId);
        });
      },
      readFile(
        auth: AppBackendAuth,
        publicationId: string,
        input: {
          authorityRevision: number;
          fileId: string;
          operation: string;
          input: AppBackendJson;
          dataset?: string;
        },
        signal?: AbortSignal,
      ) {
        const published = publication(auth, publicationId);
        if (!published || published.authorityRevision !== input.authorityRevision) throw notFound();
        const capability = resolveTargetCapability(published.capabilities, input.dataset);
        const { workspaceId } = published,
          datasetId = capability.datasetId,
          operation = capability.operations.find((operation) => operation.name === input.operation);
        if (!operation?.readOnly) throw notFound();
        const scope = {
          workspaceId,
          datasetId,
          revision: capability.revision,
          revisionSha256: capability.revisionSha256,
          operationId: operation.operationId,
          access: { kind: "app" as const, appId: publicationId },
        };
        const { authority } = host.authorize(auth, scope);
        // Access as the read found it, checked again before each chunk leaves.
        const permitted = () => {
          current();
          if (
            publication(auth, publicationId)?.authorityRevision !== input.authorityRevision ||
            JSON.stringify(host.authorize(auth, scope).authority) !== JSON.stringify(authority)
          )
            throw notFound();
        };
        let opened: ReturnType<typeof files.openAttached> | undefined;
        const read = host.readOperation(
          auth,
          {
            ...scope,
            input: input.input,
            idempotencyKey: randomUUID(),
            signal: liveSignal(signal),
          },
          (result) =>
            (opened = files.openAttached({ workspaceId, datasetId }, input.fileId, result)),
        );
        return read.then(
          (file) => ({ ...file, permitted }),
          async (error: unknown) => {
            await opened?.bytes.return?.();
            throw error;
          },
        );
      },
      /** Binds every Collection a shared publication names, together, and returns their ids. */
      bindPublication(
        auth: AppBackendAuth,
        input: {
          workspaceId: string;
          datasetId?: string;
          publicationId: string;
          /** 64-hex prior publication id; every candidate dataset must still have an active binding from it. */
          requireActiveBindingsFrom?: string;
        },
      ): string[] {
        owner(auth, input.workspaceId);
        const loaded = loadAppPublication(auth, input.publicationId, true);
        if (loaded.local || loaded.workspaceId !== input.workspaceId) throw notFound();
        const operations = loaded.candidate.capabilities.map((declared) => {
          if (declared.kind !== "dataset") throw notFound();
          return bindingOf(
            loaded.candidate,
            input.workspaceId,
            declared.datasetId,
            input.publicationId,
          );
        });
        if (
          !operations.length ||
          (input.datasetId !== undefined &&
            !operations.some((entry) => entry.datasetId === input.datasetId))
        )
          throw notFound();
        const settled = storage.db
          .prepare(`SELECT b.binding_json AS binding_json FROM sync_relay_app_publications p
          JOIN dohc_dataset_bindings b ON b.workspace_id=p.workspace_id AND b.app_id=p.publication_id AND b.dataset_id=?2
          JOIN dohc_dataset_journals j ON j.workspace_id=b.workspace_id AND j.dataset_id=b.dataset_id AND j.active=1
          JOIN dohc_dataset_catalog c ON c.workspace_id=b.workspace_id AND c.dataset_id=b.dataset_id
          WHERE p.publication_id=?1 AND p.audience='owner' AND p.active=1 AND p.owner_state='current'
          AND NOT EXISTS (SELECT 1 FROM dohc_dataset_lifecycle l
            WHERE l.workspace_id=b.workspace_id AND l.dataset_id=b.dataset_id AND l.archived=1)`);
        const isSettled = (datasetId: string) => {
          const row = settled.get(input.publicationId, datasetId);
          if (!row) return false;
          try {
            const binding = JSON.parse(String(row.binding_json)) as {
              revision: number;
              revisionSha256: string;
            };
            resolveCompatibleDatasetRevision(
              storage.db,
              { workspaceId: input.workspaceId, datasetId },
              binding,
            );
            return true;
          } catch {
            return false;
          }
        };
        if (
          !input.requireActiveBindingsFrom &&
          auth.kind === "named" &&
          !auth.agent &&
          !auth.launch &&
          operations.every(({ datasetId }) => isSettled(datasetId))
        )
          return operations.map((entry) => entry.datasetId);
        host.setBindings(auth, { workspaceId: input.workspaceId, operations }, () => {
          const pending = pendingSharedPublication(storage, input.publicationId);
          if (
            pending &&
            input.requireActiveBindingsFrom !== undefined &&
            input.requireActiveBindingsFrom !== pending.requireActiveBindingsFrom
          )
            throw relayError(
              "conflict",
              "Collection access changed while deploying. Review and approve the app again.",
            );
          const requiredFrom =
            input.requireActiveBindingsFrom ?? pending?.requireActiveBindingsFrom;
          if (requiredFrom === input.publicationId)
            throw relayError(
              "conflict",
              "Collection access changed while deploying. Review and approve the app again.",
            );
          if (requiredFrom)
            assertActiveDatasetBindings(
              storage,
              input.workspaceId,
              operations.map((entry) => entry.datasetId),
              requiredFrom,
            );
          for (const { datasetId } of operations)
            requireDatasetActiveForApproval(input.workspaceId, datasetId);
          const now = nowMs();
          activateOwnerPublication(storage, input.publicationId, now);
          activateSharedPublication(storage, input.publicationId, {
            ...(requiredFrom === undefined ? {} : { expectedCurrentPublicationId: requiredFrom }),
            nowMs: now,
          });
        });
        return operations.map((entry) => entry.datasetId);
      },
      publishCanvasApp(input: CanvasApproval) {
        current();
        const { workspaceId, ownerUserId, candidate } = input;
        if (
          candidate.versionId !== MAIN_VERSION_ID ||
          candidate.inputs.some((file) => !file.path.startsWith(`${candidate.appRoot}/`)) ||
          [candidate.appRoot, ...candidate.inputs.map((file) => file.path)].some(
            (path) => visibleSharePath(WHOLE_WORKSPACE, path) !== path,
          ) ||
          carriesAppGrant(candidate)
        )
          throw badRequest("Include a Main app with only its own files and shared list actions.");
        const approval = prepareCanvasApproval(input);
        const operations = candidate.capabilities.map((cap) => {
          if (
            cap.kind !== "dataset" ||
            cap.linkReads ||
            cap.createFields ||
            capability(candidate, workspaceId, cap.datasetId).operations.some(
              (op) => op.access === "owner",
            )
          )
            throw badRequest("Only shared list actions can run on a received canvas.");
          return bindingOf(candidate, workspaceId, cap.datasetId, approval.publicationId);
        });
        const write = () => {
          for (const { datasetId } of operations)
            requireDatasetActiveForApproval(workspaceId, datasetId);
          approval.write(storage, limits, nowMs());
        };
        if (!operations.length) storage.tx(write);
        else
          host.setBindings(
            { kind: "named", workspaceId, userId: ownerUserId },
            { workspaceId, operations },
            write,
          );
        return { publicationId: approval.publicationId, authorityRevision: 1 };
      },
      unbindPublication(
        auth: AppBackendAuth,
        input: { workspaceId: string; datasetId: string; publicationId: string },
      ): void {
        const multi = storage.db
          .prepare(
            "SELECT candidate,owner_user_id FROM sync_relay_local_dataset_apps WHERE workspace_id=? AND app_id=? AND dataset_id IS NULL",
          )
          .get(input.workspaceId, input.publicationId);
        if (multi) {
          owner(auth, input.workspaceId);
          if (auth.kind !== "named" || auth.grantId || multi.owner_user_id !== auth.userId)
            throw notFound();
          const bound = storage.db
            .prepare(
              "SELECT 1 FROM dohc_dataset_bindings WHERE workspace_id=? AND dataset_id=? AND app_id=?",
            )
            .get(input.workspaceId, input.datasetId, input.publicationId);
          if (!bound) return;
          withdrawLocalAppWorkspace(auth, {
            workspaceId: input.workspaceId,
            publicationId: input.publicationId,
          });
          return;
        }
        unbindSingleApp(auth, input);
      },
      approveLocalApp,
      approveLocalAppWorkspace(
        auth: AppBackendAuth,
        input: { workspaceId: string; candidate: unknown },
      ): { publicationId: string; authorityRevision: number } {
        const { candidate, userId } = approvalInput(auth, input);
        if (
          (candidate.capabilities.length === 0 && !candidate.external) ||
          candidate.capabilities.some((cap) => cap.kind !== "dataset")
        )
          throw badRequest("Invalid app approval.");
        const datasetCaps = candidate.capabilities as AppDatasetCapability[];
        if (datasetCaps.length === 1) {
          return approveSingleApp(
            auth,
            { workspaceId: input.workspaceId, datasetId: datasetCaps[0]!.datasetId },
            candidate,
            userId,
          );
        }
        const bindings = datasetCaps.map((declared) => {
          const verified = capability(candidate, input.workspaceId, declared.datasetId);
          const { operations: _operations, name: _name, alias: _alias, ...binding } = verified;
          return { datasetId: verified.datasetId, binding };
        });
        const appId = hash(
          JSON.stringify([
            datasetCaps.length ? "dohc-local-dataset-app-v1" : "dohc-local-unconnected-app-v1",
            input.workspaceId,
            candidate,
          ]),
        );
        const existingApp = storage.db
          .prepare(
            "SELECT authority_revision,candidate,owner_user_id FROM sync_relay_local_dataset_apps WHERE workspace_id=? AND app_id=?",
          )
          .get(input.workspaceId, appId);
        if (
          existingApp &&
          existingApp.owner_user_id === userId &&
          existingApp.candidate !== "" &&
          bindings.every((entry) =>
            Boolean(
              storage.db
                .prepare(
                  "SELECT 1 FROM dohc_dataset_bindings WHERE workspace_id=? AND dataset_id=? AND app_id=?",
                )
                .get(input.workspaceId, entry.datasetId, appId),
            ),
          )
        ) {
          for (const entry of bindings)
            requireDatasetActiveForApproval(input.workspaceId, entry.datasetId);
          return {
            publicationId: appId,
            authorityRevision: Number(existingApp.authority_revision),
          };
        }
        let authorityRevision = 1;
        const approve = () => {
          for (const entry of bindings)
            requireDatasetActiveForApproval(input.workspaceId, entry.datasetId);
          const row = storage.db
            .prepare(
              "SELECT authority_revision,candidate FROM sync_relay_local_dataset_apps WHERE workspace_id=? AND app_id=?",
            )
            .get(input.workspaceId, appId);
          authorityRevision = row ? Number(row.authority_revision) + 1 : 1;
          const kept = JSON.stringify(candidate);
          accountWorkspace(
            input.workspaceId,
            Buffer.byteLength(kept) -
              (row ? Buffer.byteLength(String(row.candidate)) : -localAppBytes(appId)),
          );
          storage.db
            .prepare(
              "INSERT INTO sync_relay_local_dataset_apps VALUES(?,?,NULL,?,?,?) ON CONFLICT(workspace_id,app_id) DO UPDATE SET candidate=excluded.candidate,authority_revision=excluded.authority_revision",
            )
            .run(input.workspaceId, appId, userId, kept, authorityRevision);
          const recordAppDataset = storage.db.prepare(
            "INSERT OR IGNORE INTO sync_relay_local_dataset_app_datasets VALUES(?,?,?)",
          );
          for (const entry of bindings)
            recordAppDataset.run(input.workspaceId, appId, entry.datasetId);
        };
        if (bindings.length === 0) storage.tx(approve);
        else
          host.setBindings(
            auth,
            {
              workspaceId: input.workspaceId,
              operations: bindings.map((entry) => ({
                datasetId: entry.datasetId,
                appId,
                binding: entry.binding,
              })),
            },
            approve,
          );
        return { publicationId: appId, authorityRevision };
      },
      withdrawLocalAppWorkspace,
      setDataGrant(
        auth: AppBackendAuth,
        input: {
          workspaceId: string;
          datasetId: string;
          grantId: string;
          grant: DatasetDataGrant | null;
        },
      ): void {
        owner(auth, input.workspaceId);
        const target = storage.getShareGrant(input.grantId);
        if (!target || target.principalKind !== "user" || !target.principalUserId) throw notFound();
        const key =
          input.grant === null
            ? datasetPrincipalKey(input.workspaceId, input.grantId, target.principalUserId)
            : named(input.workspaceId, input.grantId, target.principalUserId).principalKey;
        host.setDataGrant(auth, { ...input, principalKey: key });
      },
      /**
       * A canvas share's list grants, with the share rows `commit` writes, in
       * one transaction. Only the owner includes a list, and below Edit only
       * operations that read.
       */
      setCanvasDataGrants(
        auth: AppBackendAuth,
        input: {
          workspaceId: string;
          principalKey: string;
          access: ShareAccess;
          lists: ReadonlyArray<{ datasetId: string; grant: DatasetDataGrant }>;
        },
        commit: () => void,
      ): void {
        owner(auth, input.workspaceId);
        const entries = input.lists.map(({ datasetId, grant }) => {
          const scope = { workspaceId: input.workspaceId, datasetId };
          const approved = host.approvedRevision(auth, scope);
          if (
            grant.revision !== approved.revision ||
            grant.revisionSha256 !== approved.revisionSha256
          )
            throw relayError(
              "conflict",
              "The Collection's rules changed after you chose this access. Choose it again.",
            );
          const { operations } = approved.definition;
          const chosen = grant.operationIds.map((id) =>
            operations.find((operation) => operation.operationId === id),
          );
          if (chosen.some((operation) => !operation))
            throw badRequest("A list has no such operation. Choose from its current operations.");
          if (chosen.some((operation) => operation!.access === "owner"))
            throw badRequest("Only the list's owner runs an owner-only operation.");
          if (chosen.some((operation) => operation!.access === "webhook"))
            throw badRequest("An incoming webhook operation runs only from its webhook.");
          const writes = chosen.some((operation) => !operation!.readOnly);
          if (writes && input.access !== "edit")
            throw relayError(
              "invalid_access",
              "At View or Comment, a list can only be read. Share the canvas at Edit to let them change it.",
            );
          return { ...scope, principalKey: input.principalKey, grant };
        });
        host.setDataGrants(auth, entries, commit);
      },
      removeDataGrant(
        auth: AppBackendAuth,
        input: { workspaceId: string; datasetId: string; principalKey: string },
      ): void {
        owner(auth, input.workspaceId);
        host.setDataGrant(auth, { ...input, grant: null });
      },
      /** A Collection's grants and the actions its rules offer, for its Owner. */
      permissions(
        auth: AppBackendAuth,
        input: { workspaceId: string; datasetId: string; after?: string; limit?: number },
      ) {
        owner(auth, input.workspaceId);
        const page = host.permissions(auth, input);
        const approved = host.approvedRevision(auth, input);
        return {
          ...page,
          rules: {
            revision: approved.revision,
            revisionSha256: approved.revisionSha256,
            actions: approved.definition.operations
              .filter((operation) => operation.access !== "owner" && operation.access !== "webhook")
              .map(({ operationId, name, readOnly }) => ({ operationId, name, readOnly })),
          },
        };
      },
      async deleteWorkspaces(datasets: readonly { workspaceId: string; datasetId: string }[]) {
        for (const scope of datasets) await host.retireScope(scope);
      },
      /** After an account's rows are purged: removes these workspaces' bytes no row names any more. */
      async collectFiles(workspaceIds: readonly string[]) {
        for (const workspaceId of workspaceIds) await blobs.collect(workspaceId);
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
export type RelayDatasetHost = Awaited<ReturnType<typeof createRelayDatasetHost>>;
