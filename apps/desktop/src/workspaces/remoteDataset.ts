import { z } from "zod";
import { createHash } from "node:crypto";
import {
  DatasetCursor as CursorSchema,
  DatasetBatchOutcome,
  DatasetInvocationResult,
  DatasetResult,
  DesktopDatasetResult,
  DatasetPermissionsPage,
  DatasetHistoryPage,
  DatasetHistoryRevision,
  DatasetLifecyclePage,
  DatasetTracePage,
  DatasetLifecycleState,
  DatasetPendingAttemptsPage,
  DatasetMigrationCandidate,
  DatasetMigrationPreviewPage,
  DatasetDeletePreview,
  DatasetDeleted,
  DatasetApproval,
  type DatasetPlace,
  type DatasetRowOutcome,
} from "@dohc/cli/dataset";
import type { ResolvedDatasetRequest as DatasetRequest } from "./datasetAddress";
import {
  parseDatasetDescription,
  parseDatasetRevision,
  type AppDatasetRevisionLookup,
  type DatasetDescription,
  type DatasetRevision,
} from "@dohc/security-contract/dataset";
import { verifyDatasetArtifacts } from "@dohc/security-contract/dataset-artifacts";
import {
  APP_BACKEND_CATCH_UP_HEADER,
  type AppBackendFile,
} from "@dohc/security-contract/app-backend";
import type { DatasetCursor } from "@dohc/app-backend-runtime/journal";
import type { RecoveryImportReceipt } from "@dohc/app-backend-runtime/recovery-install";
import { isAppBackendRuntimeError } from "@dohc/app-backend-runtime";
import type { LocalDatasetBatch, LocalDatasetInvocation } from "./localDatasetHost";
import type { CloudCredentials } from "./cloudCredentialStore";
import { credentialScopedOperation } from "./credentialScopedOperation";
import { RELAY_FETCH_TIMEOUT_MS } from "./sharedChannels";
import { RelaySessionError } from "../mainChatIpcHandlers";
import { LET_GO, NothingSent } from "../ipc/changeAccount";
import { wasLetGo } from "./offlineCollectionWrites";
import { retryAfterMs } from "./retryAfter";
import type { DatasetTransferReceipt, DatasetTransferTarget } from "./localDatasetTransfer";
import type {
  createDatasetHost,
  DatasetTraceEntry,
  PersistentSqlParam,
  PersistentSqlResult,
} from "@dohc/app-backend-runtime/dataset-host";
import type { CollectionAutomationPress } from "@dohc/automation-executor/collection-automations";
import type { AutomationPressActor } from "@dohc/workspace-engine-client";

/** The HTTP status a failure carries, or 0 when no answer arrived. */
const httpStatus = (error: unknown): number =>
  error instanceof Error && "status" in error && typeof error.status === "number"
    ? error.status
    : 0;

type RuntimeDatasetHost = ReturnType<typeof createDatasetHost>;

export const DatasetCatalogPage = z
  .object({
    datasets: z.array(z.unknown().transform((value) => parseDatasetDescription(value))).max(100),
    nextCursor: z.string().uuid().nullable(),
  })
  .strict();

/** `onlyHere`: the window took the Collection for one on this computer alone, so a server's refuses the change unsent. */
interface FromWindow {
  onlyHere?: boolean;
}
export interface DatasetRules {
  revision: DatasetRevision;
  schemaSql: string;
  operationSource: string;
}
export interface OwnerDatasetData {
  prepareMigrationCandidate?(
    input: Parameters<RuntimeDatasetHost["prepareMigration"]>[1],
  ): Promise<DatasetMigrationCandidate>;
  approveMigrationCandidate?(
    input: Parameters<RuntimeDatasetHost["approveMigration"]>[1],
  ): ReturnType<RuntimeDatasetHost["approveMigration"]>;
  migrationPreviewPage?(
    input: Parameters<RuntimeDatasetHost["migrationPreviewPage"]>[1],
  ): Promise<DatasetMigrationPreviewPage>;
  discardMigrationCandidate?(
    input: Parameters<RuntimeDatasetHost["discardMigration"]>[1],
  ): Promise<void>;
  inspect?(
    datasetId: string,
    options?: { includeArchived?: boolean },
  ): Promise<{
    dataset: DatasetDescription;
    copy?: import("@dohc/cli/dataset").DatasetCopyStatus;
    place?: DatasetPlace;
  }>;
  historyRevision?(input: {
    datasetId: string;
    revisionSha256: string;
  }): Promise<DatasetHistoryRevision>;
  history(input: {
    datasetId: string;
    beforeRevision?: number;
    limit?: number;
    metadataOnly?: boolean;
    /** Only a Collection kept on this computer answers it. Older servers refuse a word they do not know. */
    tables?: boolean;
    signal?: AbortSignal;
  }): Promise<DatasetHistoryPage & { place?: DatasetPlace }>;
  list(input: {
    after?: string;
    limit?: number;
    includeArchived?: boolean;
  }): Promise<{ datasets: DatasetDescription[]; nextCursor: string | null }>;
  describe(datasetId: string, input?: { includeArchived?: boolean }): Promise<DatasetDescription>;
  lifecycle?(input: {
    datasetId: string;
    after?: string;
    limit?: number;
  }): Promise<DatasetLifecyclePage>;
  deletionStatus?(input: { datasetId: string }): Promise<{ deleted: boolean }>;
  deletePreview?(input: {
    datasetId: string;
    after?: string;
    limit?: number;
  }): Promise<DatasetDeletePreview>;
  deleteDataset?(input: {
    datasetId: string;
    expected: DatasetCursor;
    reviewToken: string;
    acknowledge: true;
  }): Promise<DatasetDeleted>;
  archive?(input: { datasetId: string }): Promise<DatasetLifecycleState>;
  restore?(input: { datasetId: string }): Promise<DatasetLifecycleState>;
  pendingAttempts?(input: {
    datasetId: string;
    after?: number;
    limit?: number;
  }): Promise<DatasetPendingAttemptsPage>;
  reconcileAttempt?(input: {
    datasetId: string;
    reference: string;
    acknowledge: true;
  }): Promise<{ cleared: true }>;
  cancelAttempt?(input: {
    datasetId: string;
    reference: string;
    acknowledge: true;
  }): Promise<{ cancelled: true }>;
  approvedArtifacts(datasetId: string): Promise<{
    revision: DatasetRevision;
    schemaSql: string;
    operationSource: string;
    active: boolean;
    cursor: DatasetCursor;
    checkpointSha256: string;
  }>;
  /**
   * The approved rules and the source they run. A synced Collection's copy answers with the ones it
   * has, also offline. With `current`, its server does. A copy that lacks the source's text still answers
   * when `operation` is an action, with the compiled source it runs.
   */
  approvedRules(
    datasetId: string,
    options?: { current?: boolean; operation?: string },
  ): Promise<DatasetRules>;
  /**
   * With `after`, the owner's server returns the journal from there, when it fits.
   */
  invoke(
    input: LocalDatasetInvocation & { after?: DatasetCursor } & FromWindow,
  ): Promise<DatasetInvocationResult & { catchUp?: DatasetCatchUp; place?: DatasetPlace }>;
  /** Runs one write on many records. Each row answers its own outcome, in order. */
  invokeMany?(
    input: LocalDatasetBatch & FromWindow,
  ): Promise<{ rows: DatasetRowOutcome[]; place?: DatasetPlace }>;
  upload(
    input: Extract<DatasetRequest, { action: "upload" }> & { signal?: AbortSignal } & FromWindow,
  ): Promise<{ file: AppBackendFile; replayed: boolean }>;
  file(
    input: Extract<DatasetRequest, { action: "file" }> & { signal?: AbortSignal },
  ): Promise<{ file: AppBackendFile; bytes: Uint8Array }>;
  permissions?(
    input: Extract<DatasetRequest, { action: "permissions" }>,
  ): Promise<DatasetPermissionsPage>;
  setGrant?(input: Extract<DatasetRequest, { action: "setGrant" | "removeGrant" }>): Promise<void>;
  /** Presses a button on the server, which runs its automation. The owner's route only. */
  press?(input: DatasetServerPressInput): Promise<CollectionAutomationPress>;
  querySql?(input: {
    datasetId: string;
    sql: string;
    params?: PersistentSqlParam[];
    explain?: boolean;
    limit?: number;
    signal?: AbortSignal;
  }): Promise<PersistentSqlResult & { copy?: import("@dohc/cli/dataset").DatasetCopyStatus }>;
  trace?(input: {
    datasetId: string;
    limit?: number;
  }): Promise<{ entries: DatasetTraceEntry[]; limit: number }>;
}

/** A Collection's data on a server, where its owner also reads its grants and presses its buttons. */
export type RemoteDatasetData = OwnerDatasetData &
  Required<Pick<OwnerDatasetData, "permissions" | "press" | "setGrant">> &
  DatasetGovernance;

/** A Collection's rules on the server: who approved the ones it runs, and a new Collection's first ones. */
export interface DatasetGovernance {
  activate(input: {
    revision: DatasetRevision;
    schemaSql: string;
    operationSource: string;
    approvalAgent?: import("@dohc/security-contract/approval-provenance").ApprovalAgent | null;
  }): Promise<DatasetRevision>;
  approval(datasetId: string): Promise<DatasetApproval>;
  /** The Owner approves the rules the Collection runs again. */
  confirmApproval(datasetId: string, revisionSha256: string): Promise<DatasetApproval>;
}

/** A press the server runs: who pressed is the server's to know; an agent that pressed for them is provenance. */
export interface DatasetServerPressInput {
  datasetId: string;
  table: string;
  field: string;
  recordId: string;
  pressId: string;
  /** The names of the actions the person was told can't be undone and chose to run. */
  confirmed: readonly string[];
  by: AutomationPressActor;
}
const PressAnswer = z.union([
  z.object({ busy: z.literal(true) }).strict(),
  z
    .object({
      busy: z.literal(false),
      claimId: z.string().min(1).max(256),
      settled: z
        .object({
          outcome: z.enum(["done", "skipped", "failed", "ended"]),
          error: z.string().max(4096).nullable(),
        })
        .strict()
        .nullable(),
    })
    .strict(),
]);
const identity = z.string().uuid();
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const artifacts = z
  .object({
    revision: z.unknown().transform((value) => parseDatasetRevision(value)),
    schemaSql: z
      .string()
      .min(1)
      .max(256 * 1024),
    operationSource: z
      .string()
      .min(1)
      .max(256 * 1024),
    active: z.boolean(),
    cursor: z
      .object({
        workspaceId: z.string().min(1),
        datasetId: identity,
        hostEpoch: z.string().min(1),
        approvedRevisionHash: sha256,
        revision: z.number().int().nonnegative(),
        digest: sha256,
      })
      .strict(),
    checkpointSha256: sha256,
  })
  .strict();

const DatasetCatchUp = z
  .object({
    head: z.unknown(),
    records: z.array(z.unknown()).max(32),
    changesets: z.array(z.string()).max(32),
  })
  .strict();
/** The journal after a kept copy's cursor, as one change's response carries it. The copy checks it. */
export type DatasetCatchUp = z.infer<typeof DatasetCatchUp>;

/** A remote authority is never replaced by a local fallback when the server is unavailable. */
export function createRemoteDatasetData(input: {
  workspaceId: string;
  credentials: CloudCredentials;
  credentialGeneration: number;
  signal: AbortSignal;
  /** Main derives this from the pinned share-view marker, never a renderer request. */
  shareId?: string;
  currentCredentialGeneration(): number;
  assertCurrent(): void;
  relayJson(credentials: CloudCredentials, path: string, init: RequestInit): Promise<unknown>;
}): RemoteDatasetData {
  const session = credentialScopedOperation({
    capturedGeneration: input.credentialGeneration,
    currentGeneration: input.currentCredentialGeneration,
    assertCurrent() {
      input.signal.throwIfAborted();
      input.assertCurrent();
    },
  });
  const base =
    input.shareId === undefined
      ? `/sync/${encodeURIComponent(input.workspaceId)}/datasets`
      : `/sync/shares/${encodeURIComponent(input.shareId)}/datasets`;
  const place: DatasetPlace = {
    kind: "server",
    host: new URL(input.credentials.relayUrl ?? input.credentials.serverUrl).host,
  };
  const path = (datasetId: string) => `${base}/${identity.parse(datasetId)}`;
  const confirmationSignal = () =>
    AbortSignal.any([input.signal, AbortSignal.timeout(RELAY_FETCH_TIMEOUT_MS)]);
  const request = (
    url: string,
    body?: unknown,
    signal = input.signal,
    headers: Record<string, string> = {},
    bytes?: Uint8Array,
  ) =>
    session.run(async () => {
      signal.throwIfAborted();
      const value = await input.relayJson(input.credentials, url, {
        signal,
        method: body === undefined ? "GET" : "POST",
        ...(body === undefined
          ? {}
          : bytes
            ? {
                // A file goes as its bytes, with what it is in a header.
                headers: {
                  "content-type": "application/octet-stream",
                  "x-dohc-app-meta": encodeURIComponent(JSON.stringify(body)),
                },
                body: bytes as Uint8Array<ArrayBuffer>,
              }
            : {
                headers: { "content-type": "application/json", ...headers },
                body: JSON.stringify(body),
              }),
      });
      signal.throwIfAborted();
      return value;
    });
  /** The owner's agent, which the server records. A share's recipient sends none. */
  const sentAgent = (agent: LocalDatasetInvocation["agent"]) =>
    agent && input.shareId === undefined
      ? {
          agent:
            agent.agentId === undefined
              ? { depth: agent.depth }
              : { depth: agent.depth, agentId: agent.agentId },
        }
      : {};
  const approvedArtifacts: OwnerDatasetData["approvedArtifacts"] = async (datasetId) => {
    if (input.shareId !== undefined)
      throw new Error("Only the Collection owner can read its approved source.");
    const result = artifacts.parse(await request(`${path(datasetId)}/artifacts`));
    verifyDatasetArtifacts(result);
    if (
      result.revision.datasetId !== datasetId ||
      result.cursor.datasetId !== datasetId ||
      result.cursor.workspaceId !== input.workspaceId ||
      result.cursor.approvedRevisionHash !== result.revision.revisionSha256
    )
      throw new Error("The server returned different Collection rules.");
    return result;
  };
  const invoke: OwnerDatasetData["invoke"] = async (invocation) => {
    const { datasetId, revision, revisionSha256, operationId, idempotencyKey, after, agent } =
      invocation;
    const signal = invocation.signal
      ? AbortSignal.any([input.signal, invocation.signal])
      : input.signal;
    // Nothing waits between this and the request, so what a window let go of by now never leaves this computer.
    if (wasLetGo(idempotencyKey)) throw new NothingSent(LET_GO);
    const { catchUp, ...result } = z.record(z.string(), z.unknown()).parse(
      await request(
        `${path(datasetId)}/invoke`,
        {
          revision,
          revisionSha256,
          operationId,
          input: invocation.input,
          idempotencyKey,
          ...sentAgent(agent),
          ...(invocation.approved ? { approved: true } : {}),
        },
        signal,
        after === undefined || input.shareId !== undefined
          ? {}
          : { [APP_BACKEND_CATCH_UP_HEADER]: JSON.stringify(after) },
      ),
    );
    // The change is committed whatever the journal holds; the copy catches up later without it.
    const journal = DatasetCatchUp.safeParse(catchUp);
    return {
      ...DatasetInvocationResult.parse(result),
      ...(journal.success ? { catchUp: journal.data } : {}),
      place,
    };
  };
  return {
    async lifecycle(value) {
      const query = new URLSearchParams();
      if (value.after) query.set("after", value.after);
      if (value.limit) query.set("limit", String(value.limit));
      return DatasetLifecyclePage.parse(
        await request(`${path(value.datasetId)}/lifecycle${query.size ? `?${query}` : ""}`),
      );
    },
    async trace(value) {
      const query = value.limit === undefined ? "" : `?limit=${value.limit}`;
      return DatasetTracePage.parse(await request(`${path(value.datasetId)}/trace${query}`));
    },
    async deletionStatus(value) {
      if (input.shareId !== undefined)
        throw new Error("Open the original workspace to manage this Collection.");
      return z
        .object({ deleted: z.boolean() })
        .strict()
        .parse(
          await request(
            `${path(value.datasetId)}/deletion-status`,
            undefined,
            confirmationSignal(),
          ),
        );
    },
    async deletePreview(value) {
      if (input.shareId !== undefined)
        throw new Error("Open the original workspace to delete this Collection.");
      const query = new URLSearchParams();
      if (value.after !== undefined)
        query.set("after", z.string().min(1).max(256).parse(value.after));
      if (value.limit !== undefined)
        query.set("limit", String(z.number().int().min(1).max(100).parse(value.limit)));
      const result = DatasetDeletePreview.parse(
        await request(`${path(value.datasetId)}/delete-preview${query.size ? `?${query}` : ""}`),
      );
      if (
        result.cursor.workspaceId !== input.workspaceId ||
        result.cursor.datasetId !== value.datasetId ||
        result.apps.some(
          (app, index) =>
            app.binding.datasetId !== value.datasetId ||
            app.appId <= (index ? result.apps[index - 1]!.appId : (value.after ?? "")),
        ) ||
        (result.nextCursor !== null && result.nextCursor !== result.apps.at(-1)?.appId)
      )
        throw new Error("The deletion review changed. Review this Collection again.");
      return result;
    },
    async deleteDataset(value) {
      if (input.shareId !== undefined)
        throw new Error("Open the original workspace to delete this Collection.");
      const expected = CursorSchema.parse(value.expected);
      if (expected.workspaceId !== input.workspaceId || expected.datasetId !== value.datasetId)
        throw new Error("This deletion belongs to another Collection.");
      z.literal(true).parse(value.acknowledge);
      const result = DatasetDeleted.parse(
        await request(
          `${path(value.datasetId)}/delete`,
          { expected, reviewToken: sha256.parse(value.reviewToken), acknowledge: true },
          confirmationSignal(),
        ),
      );
      if (result.datasetId !== value.datasetId)
        throw new Error(
          "The server did not confirm this Collection deletion. Refresh the Collection.",
        );
      return result;
    },
    async archive(value) {
      return DatasetLifecycleState.parse(await request(`${path(value.datasetId)}/archive`, {}));
    },
    async restore(value) {
      return DatasetLifecycleState.parse(await request(`${path(value.datasetId)}/restore`, {}));
    },
    async pendingAttempts(value) {
      const query = new URLSearchParams();
      if (value.after !== undefined) query.set("after", String(value.after));
      if (value.limit) query.set("limit", String(value.limit));
      const result = DatasetPendingAttemptsPage.parse(
        await request(`${path(value.datasetId)}/pending-attempts${query.size ? `?${query}` : ""}`),
      );
      if (
        result.datasetId !== value.datasetId ||
        (result.nextAfter !== null && result.nextAfter <= (value.after ?? 0))
      )
        throw new Error("The server returned a different pending submission page.");
      return result;
    },
    async reconcileAttempt(value) {
      return z
        .object({ cleared: z.literal(true) })
        .strict()
        .parse(
          await request(`${path(value.datasetId)}/reconcile-attempt`, {
            reference: value.reference,
            acknowledge: value.acknowledge,
          }),
        );
    },
    async cancelAttempt(value) {
      return z
        .object({ cancelled: z.literal(true) })
        .strict()
        .parse(
          await request(`${path(value.datasetId)}/cancel-attempt`, {
            reference: value.reference,
            acknowledge: value.acknowledge,
          }),
        );
    },
    async permissions(value) {
      const query = new URLSearchParams();
      if (value.after) query.set("after", value.after);
      if (value.limit) query.set("limit", String(value.limit));
      const page = z
        .looseObject({})
        .parse(
          await request(`${path(value.datasetId)}/permissions${query.size ? `?${query}` : ""}`),
        );
      // A server from before workspace membership ended still sends its members' defaults.
      delete page.defaults;
      return DatasetPermissionsPage.parse(page);
    },
    async press(value) {
      if (input.shareId !== undefined)
        throw new Error("Open the original workspace to press this button.");
      const { datasetId, table, field, recordId, pressId, confirmed, by } = value;
      return PressAnswer.parse(
        await request(`${path(datasetId)}/press`, {
          table,
          field,
          recordId,
          pressId,
          confirmed: [...confirmed],
          ...(by.kind === "agent" ? { agent: { originId: by.originId, depth: by.depth } } : {}),
        }),
      );
    },
    async setGrant(value) {
      const result = await request(
        `${path(value.datasetId)}/grants`,
        value.action === "setGrant"
          ? { grantId: value.grantId, grant: value.grant }
          : { principalKey: value.principalKey, grant: null },
      );
      z.object({ ok: z.literal(true) })
        .strict()
        .parse(result);
    },
    async historyRevision(value) {
      if (input.shareId !== undefined)
        throw new Error("Open the original workspace to inspect Collection rules.");
      const result = DatasetHistoryRevision.parse(
        await request(
          `${path(value.datasetId)}/history-revision?revisionSha256=${sha256.parse(value.revisionSha256)}`,
        ),
      );
      verifyDatasetArtifacts(result);
      if (
        result.revision.datasetId !== value.datasetId ||
        result.revision.revisionSha256 !== value.revisionSha256
      )
        throw new Error("The server returned another Collection revision.");
      return result;
    },
    async history(page) {
      const query = new URLSearchParams();
      if (page.metadataOnly !== undefined) query.set("metadataOnly", String(page.metadataOnly));
      if (page.beforeRevision !== undefined)
        query.set("beforeRevision", String(z.number().int().positive().parse(page.beforeRevision)));
      if (page.limit !== undefined)
        query.set("limit", String(z.number().int().min(1).max(100).parse(page.limit)));
      const result = DatasetHistoryPage.parse(
        await request(
          `${path(page.datasetId)}/history${query.size ? `?${query}` : ""}`,
          undefined,
          page.signal ? AbortSignal.any([input.signal, page.signal]) : input.signal,
        ),
      );
      if (
        result.datasetId !== page.datasetId ||
        result.entries.some(
          (row, index) =>
            row.revision >=
            (index
              ? result.entries[index - 1]!.revision
              : (page.beforeRevision ?? Number.MAX_SAFE_INTEGER)),
        ) ||
        (result.nextBeforeRevision !== null &&
          result.nextBeforeRevision !== result.entries.at(-1)?.revision)
      )
        throw new Error("The server returned an invalid Collection history page.");
      return { ...result, place };
    },
    async list(page) {
      const query = new URLSearchParams();
      if (page.includeArchived !== undefined)
        query.set("includeArchived", String(page.includeArchived));
      if (page.after) query.set("after", identity.parse(page.after));
      if (page.limit !== undefined)
        query.set("limit", String(z.number().int().min(1).max(100).parse(page.limit)));
      const raw = await request(`${base}${query.size ? `?${query}` : ""}`);
      const result = DatasetCatalogPage.parse(raw);
      if (
        result.datasets.some(
          (row, index) =>
            row.datasetId <= (index ? result.datasets[index - 1]!.datasetId : (page.after ?? "")),
        ) ||
        (result.nextCursor !== null && result.nextCursor !== result.datasets.at(-1)?.datasetId)
      )
        throw new Error("The Collection list changed. Reload it.");
      return { datasets: result.datasets, nextCursor: result.nextCursor };
    },
    async describe(datasetId, options) {
      const result = parseDatasetDescription(
        await request(
          `${path(datasetId)}${options?.includeArchived ? "?includeArchived=true" : ""}`,
        ),
      );
      if (result.datasetId !== datasetId)
        throw new Error("The server returned a different Collection.");
      return result;
    },
    approvedArtifacts,
    approvedRules: approvedArtifacts,
    async activate({ revision, schemaSql, operationSource, approvalAgent }) {
      if (input.shareId !== undefined)
        throw new Error("Only the Owner or an Admin can create a Collection.");
      verifyDatasetArtifacts({ revision, schemaSql, operationSource });
      const approved = parseDatasetRevision(
        await request(`${path(revision.datasetId)}/activate`, {
          revision,
          schemaSql,
          operationSource,
          ...(approvalAgent ? { approvalAgent } : {}),
        }),
      );
      if (approved.revisionSha256 !== revision.revisionSha256)
        throw new Error("The server answered the Collection's creation unexpectedly.");
      return approved;
    },
    async approval(datasetId) {
      if (input.shareId !== undefined)
        throw new Error("Open the original workspace to see who approved these rules.");
      return DatasetApproval.parse(await request(`${path(datasetId)}/approval`));
    },
    async confirmApproval(datasetId, revisionSha256) {
      if (input.shareId !== undefined) throw new Error("Only the Owner can approve these rules.");
      const result = DatasetApproval.parse(
        await request(`${path(datasetId)}/confirm-approval`, {
          revisionSha256: sha256.parse(revisionSha256),
        }),
      );
      if (result.revisionSha256 !== revisionSha256 || result.approvedBy?.role !== "owner")
        throw new Error("The server did not confirm this approval. Refresh the Collection.");
      return result;
    },
    async prepareMigrationCandidate(value) {
      if (value.restoreRemovedField)
        throw new Error("Restoring field values requires a private local list.");
      if (input.shareId !== undefined)
        throw new Error("Only the Collection owner can change its rules.");
      if (
        value.workspaceId !== input.workspaceId ||
        value.expected.workspaceId !== input.workspaceId ||
        value.expected.datasetId !== value.revision.datasetId
      )
        throw new Error("This change belongs to another Collection.");
      verifyDatasetArtifacts(value);
      const signal = value.signal ? AbortSignal.any([input.signal, value.signal]) : input.signal;
      const raw = await request(
        `${path(value.revision.datasetId)}/prepare-migration`,
        {
          revision: value.revision,
          schemaSql: value.schemaSql,
          operationSource: value.operationSource,
          expected: value.expected,
          migrationSql: value.migrationSql,
          ...(value.restore ? { restore: true } : {}),
        },
        signal,
      );
      const result = DatasetMigrationCandidate.parse(raw);
      if (
        result.approvedRevisionHash !== value.revision.revisionSha256 ||
        Boolean(result.restore) !== Boolean(value.restore) ||
        Object.keys(value.expected).some(
          (key) =>
            result.expected[key as keyof typeof result.expected] !==
            value.expected[key as keyof typeof value.expected],
        )
      ) {
        throw new Error(
          "The server returned a different Collection review. Prepare the change again.",
        );
      }
      return result;
    },
    async approveMigrationCandidate(value) {
      if (input.shareId !== undefined || value.workspaceId !== input.workspaceId)
        throw new Error("Only the Collection owner can change its rules.");
      const signal = value.signal ? AbortSignal.any([input.signal, value.signal]) : input.signal;
      const raw = await request(
        `${path(value.datasetId)}/approve-migration`,
        {
          candidateId: value.candidateId,
          checkpointSha256: value.checkpointSha256,
          changeSha256: value.changeSha256,
          approvalAgent: value.approvalAgent,
        },
        signal,
      );
      const result = DatasetResult.parse({ ...(raw as object), kind: "migrated" });
      if (
        result.kind !== "migrated" ||
        result.revision.datasetId !== value.datasetId ||
        result.cursor.workspaceId !== input.workspaceId ||
        result.cursor.datasetId !== value.datasetId ||
        result.cursor.approvedRevisionHash !== result.revision.revisionSha256
      ) {
        throw new Error(
          "The server did not confirm this Collection change. Refresh the Collection before reviewing it again.",
        );
      }
      return { revision: result.revision, cursor: result.cursor };
    },
    async migrationPreviewPage(value) {
      if (input.shareId !== undefined || value.workspaceId !== input.workspaceId)
        throw new Error("Only the Collection owner can review its data changes.");
      const signal = value.signal ? AbortSignal.any([input.signal, value.signal]) : input.signal;
      return DatasetMigrationPreviewPage.parse(
        await request(
          `${path(value.datasetId)}/migration-preview-page`,
          { candidateId: value.candidateId, after: value.after, limit: value.limit },
          signal,
        ),
      );
    },
    async discardMigrationCandidate(value) {
      if (input.shareId !== undefined || value.workspaceId !== input.workspaceId)
        throw new Error("Only the Collection owner can review its data changes.");
      const signal = value.signal ? AbortSignal.any([input.signal, value.signal]) : input.signal;
      z.object({ discarded: z.literal(true) })
        .strict()
        .parse(
          await request(
            `${path(value.datasetId)}/discard-migration`,
            { candidateId: value.candidateId },
            signal,
          ),
        );
    },
    invoke,
    async invokeMany(batch) {
      if (input.shareId !== undefined)
        throw new Error("Open the original workspace to save many records at once.");
      const signal = batch.signal ? AbortSignal.any([input.signal, batch.signal]) : input.signal;
      try {
        return {
          ...DatasetBatchOutcome.parse(
            await request(
              `${path(batch.datasetId)}/invoke-many`,
              {
                revision: batch.revision,
                revisionSha256: batch.revisionSha256,
                operationId: batch.operationId,
                rows: batch.rows.map((row) => ({
                  input: row.input,
                  idempotencyKey: row.idempotencyKey,
                })),
                ...sentAgent(batch.agent),
              },
              signal,
            ),
          ),
          place,
        };
      } catch (error) {
        if ((error as { status?: unknown }).status !== 404) throw error;
      }
      // A server from before invoke-many. Save the rows one at a time, for as long as a batch runs.
      const { rows, ...operation } = batch,
        outcomes: DatasetRowOutcome[] = [],
        started = performance.now();
      for (const row of rows) {
        if (outcomes.length && performance.now() - started >= 1_000) break;
        try {
          const { result, revision, replayed } = await invoke({ ...operation, ...row });
          outcomes.push({ kind: "saved", result, revision, replayed });
        } catch (error) {
          if (isAppBackendRuntimeError(error)) {
            outcomes.push({ kind: "refused", ...error.refusal });
            continue;
          }
          if (!outcomes.length) throw error;
          outcomes.push({
            kind: "uncertain",
            message: error instanceof Error ? error.message : "dohc could not confirm the save.",
          });
          break;
        }
      }
      return {
        rows: rows.map((_, index) => outcomes[index] ?? { kind: "not_run" as const }),
        place,
      };
    },
    async upload(upload) {
      const signal = upload.signal ? AbortSignal.any([input.signal, upload.signal]) : input.signal;
      const result = DatasetResult.parse({
        ...((await request(
          `${path(upload.datasetId)}/upload`,
          {
            revision: upload.revision,
            revisionSha256: upload.revisionSha256,
            idempotencyKey: upload.idempotencyKey,
            name: upload.name,
            contentType: upload.contentType,
            byteLength: upload.bytes.byteLength,
            ...(input.shareId !== undefined ? { fieldId: upload.fieldId } : {}),
          },
          signal,
          {},
          upload.bytes,
        )) as object),
        kind: "uploaded",
      });
      if (result.kind !== "uploaded") throw new Error("Invalid Collection upload result.");
      if (
        result.file.name !== upload.name ||
        result.file.contentType !== upload.contentType ||
        result.file.byteLength !== upload.bytes.byteLength ||
        result.file.sha256 !== createHash("sha256").update(upload.bytes).digest("hex")
      )
        throw new Error("The server returned a different Collection file.");
      return { file: result.file, replayed: result.replayed };
    },
    async file(file) {
      if (input.shareId !== undefined && !file.read)
        throw new Error("Choose an approved Collection read action to open this file.");
      const signal = file.signal ? AbortSignal.any([input.signal, file.signal]) : input.signal;
      const result = DesktopDatasetResult.parse({
        ...((await request(
          `${path(file.datasetId)}/file`,
          {
            revision: file.revision,
            revisionSha256: file.revisionSha256,
            fileId: file.fileId,
            ...(input.shareId !== undefined ? { read: file.read } : {}),
          },
          signal,
        )) as object),
        kind: "file",
      });
      if (result.kind !== "file") throw new Error("Invalid Collection file result.");
      if (
        result.file.fileId !== file.fileId ||
        result.file.byteLength !== result.bytes.byteLength ||
        result.file.sha256 !== createHash("sha256").update(result.bytes).digest("hex")
      )
        throw new Error("The server returned a different Collection file.");
      return { file: result.file, bytes: result.bytes };
    },
  };
}

/** Owner-authenticated streaming target for the durable local-to-shared transfer coordinator. */
export function createRemoteDatasetTransferTarget(input: {
  workspaceId: string;
  datasetId: string;
  origin: string;
  credentials: CloudCredentials;
  credentialGeneration: number;
  currentCredentialGeneration(): number;
  signal: AbortSignal;
  assertCurrent(): void;
  relayStream(credentials: CloudCredentials, path: string, init: RequestInit): Promise<unknown>;
}): DatasetTransferTarget & { status(transferId: string): Promise<RecoveryImportReceipt | null> } {
  const origin = new URL(input.origin);
  if (
    !["http:", "https:"].includes(origin.protocol) ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash
  )
    throw new Error("Choose a configured sharing server.");
  if (!input.credentials.relayUrl || new URL(input.credentials.relayUrl).origin !== origin.origin)
    throw new Error("Reconnect to this Collection's sharing server before transferring it.");
  const session = credentialScopedOperation({
    capturedGeneration: input.credentialGeneration,
    currentGeneration: input.currentCredentialGeneration,
    assertCurrent() {
      input.signal.throwIfAborted();
      input.assertCurrent();
    },
  });
  const path = (transferId: string) =>
    `/sync/${encodeURIComponent(input.workspaceId)}/datasets/${identity.parse(input.datasetId)}/imports/${identity.parse(transferId)}`;
  const receiptSchema = z
    .object({
      transferId: identity,
      manifestSha256: sha256,
      sourceCursor: CursorSchema,
      targetCursor: CursorSchema.optional(),
    })
    .strict();
  const receipt = (value: unknown, transferId: string): RecoveryImportReceipt | null => {
    if (value === null) return null;
    const result = receiptSchema.parse(value);
    if (
      result.transferId !== transferId ||
      result.sourceCursor.workspaceId !== input.workspaceId ||
      result.sourceCursor.datasetId !== input.datasetId ||
      (result.targetCursor &&
        (result.targetCursor.workspaceId !== input.workspaceId ||
          result.targetCursor.datasetId !== input.datasetId))
    )
      throw new Error("The sharing server returned another transfer receipt.");
    return result;
  };
  const status = async (transferId: string, signal = input.signal) =>
    receipt(
      await session.run(() =>
        input.relayStream(input.credentials, path(transferId), { method: "GET", signal }),
      ),
      transferId,
    );
  return {
    async importRecovery(value) {
      const signal = value.signal ? AbortSignal.any([input.signal, value.signal]) : input.signal;
      signal.throwIfAborted();
      if (
        value.sourceCursor.workspaceId !== input.workspaceId ||
        value.sourceCursor.datasetId !== input.datasetId
      )
        throw new Error("This transfer belongs to another Collection.");
      const completed = (result: RecoveryImportReceipt | null): DatasetTransferReceipt | null => {
        if (!result) return null;
        if (
          result.manifestSha256 !== value.manifestSha256 ||
          JSON.stringify(result.sourceCursor) !==
            JSON.stringify(CursorSchema.parse(value.sourceCursor))
        ) {
          throw new Error("The sharing server returned another transfer receipt.");
        }
        return result.targetCursor ? { ...result, targetCursor: result.targetCursor } : null;
      };
      const confirmed = completed(await status(value.transferId, signal));
      if (confirmed) return confirmed;
      const chunks = value.stream[Symbol.asyncIterator]();
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            signal.throwIfAborted();
            session.assertCurrent();
            const item = await chunks.next();
            if (item.done) controller.close();
            else controller.enqueue(item.value);
          } catch (error) {
            controller.error(error);
          }
        },
        async cancel() {
          await chunks.return?.();
        },
      });
      try {
        const request: RequestInit & { duplex: "half" } = {
          method: "POST",
          signal,
          duplex: "half",
          headers: {
            "content-type": "application/octet-stream",
            "x-dohc-dataset-manifest-sha256": value.manifestSha256,
            "x-dohc-dataset-source-cursor": JSON.stringify(value.sourceCursor),
          },
          body,
        };
        const result = await session.run(() =>
          input.relayStream(input.credentials, path(value.transferId), request),
        );
        const confirmed = completed(receipt(result, value.transferId));
        if (!confirmed) throw new Error("The sharing server did not confirm this transfer.");
        return confirmed;
      } catch (error) {
        signal.throwIfAborted();
        session.assertCurrent();
        const confirmed = completed(
          await status(value.transferId, signal).catch((refusal: unknown) => {
            // An ended session, lost access or a longer wait says more than an answer
            // that didn't arrive or may pass. A lasting refusal of the import stands.
            const status = httpStatus(error);
            const lasting = status >= 400 && status < 500 && status !== 408 && status !== 429;
            if (
              refusal instanceof RelaySessionError ||
              httpStatus(refusal) === 403 ||
              (!lasting && (retryAfterMs(refusal) ?? 0) > (retryAfterMs(error) ?? 0))
            )
              throw refusal;
            return null;
          }),
        );
        if (confirmed) return confirmed;
        throw error;
      } finally {
        await chunks.return?.();
      }
    },
    status,
  };
}

export async function resolveRemoteDatasetArtifacts(
  data: Pick<OwnerDatasetData, "approvedArtifacts">,
  binding: AppDatasetRevisionLookup,
): Promise<{ revision: DatasetRevision; schemaSql: string }> {
  const approved = await data.approvedArtifacts(binding.datasetId);
  if (
    !approved.active ||
    (binding.revision !== undefined && approved.revision.revision !== binding.revision) ||
    (binding.revisionSha256 !== undefined &&
      approved.revision.revisionSha256 !== binding.revisionSha256)
  ) {
    throw new Error(
      "Collection rules changed. Remove revision and revisionSha256 from app.publish.json (or update them) and prepare the app again.",
    );
  }
  return { revision: approved.revision, schemaSql: approved.schemaSql };
}

export async function resolveRemoteDatasetRevision(
  data: Pick<OwnerDatasetData, "approvedArtifacts">,
  binding: AppDatasetRevisionLookup,
): Promise<DatasetRevision> {
  return (await resolveRemoteDatasetArtifacts(data, binding)).revision;
}

export interface DatasetAuthorityRoute {
  /** Returns the durable local transfer marker once its move finished; absent means this dataset is local. */
  status(datasetId: string): Promise<import("./localDatasetTransfer").DatasetTransferStatus | null>;
  /** The durable local transfer marker as it stands now. Reading it never waits for a move or resumes one. */
  marker(datasetId: string): import("./localDatasetTransfer").DatasetTransferStatus | null;
  remote(origin: string, datasetId: string): Promise<OwnerDatasetData>;
}

/** Routes every operation for a transferred dataset to its target origin. Fenced transfers never fall back locally. */
export function createDatasetAuthorityRouter(
  local:
    | OwnerDatasetData
    | Pick<
        import("./localDatasetHost").LocalDatasetHost,
        | "list"
        | "describe"
        | "approvedArtifacts"
        | "approvedRules"
        | "prepareMigrationCandidate"
        | "approveMigrationCandidate"
        | "discardMigrationCandidate"
        | "migrationPreviewPage"
        | "invoke"
        | "invokeMany"
        | "upload"
        | "file"
        | "history"
        | "historyRevision"
        | "lifecycle"
        | "archive"
        | "restore"
        | "deletePreview"
        | "deleteDataset"
        | "deletionStatus"
        | "pendingAttempts"
        | "reconcileAttempt"
        | "cancelAttempt"
        | "querySql"
        | "trace"
      >,
  route: DatasetAuthorityRoute,
): OwnerDatasetData {
  const target = async (datasetId: string) => {
    const marker = await route.status(datasetId);
    if (!marker) return local;
    if (marker.state !== "imported" || !marker.receipt)
      throw new Error(
        "This Collection is transferring. Wait for the transfer to finish, then retry.",
      );
    return route.remote(marker.targetOrigin, datasetId);
  };
  return routeEachDataset(target, async (page) => {
    const limit = page.limit ?? 50,
      datasets: DatasetDescription[] = [];
    let after = page.after;
    // Local rows index transferred identities, including ones archived before transfer.
    // Fetch authority metadata before deciding whether an identity belongs in this view.
    for (let scannedPages = 0; ; scannedPages++) {
      const localPage = await local.list({ after, limit, includeArchived: true });
      for (let index = 0; index < localPage.datasets.length; index++) {
        // A dataset whose move hasn't finished lists from this computer, which still keeps its records.
        // Listing never waits for an unfinished move or resumes a stopped one, so a stop can't fail the whole list.
        // A finished move's dataset can still wait briefly while the move removes its archive.
        const row = localPage.datasets[index]!,
          authority =
            route.marker(row.datasetId)?.state === "imported" ? await target(row.datasetId) : local;
        after = row.datasetId;
        if (
          authority !== local &&
          authority.deletionStatus &&
          (await authority.deletionStatus({ datasetId: row.datasetId })).deleted
        )
          continue;
        const current =
          authority === local
            ? row
            : await authority.describe(row.datasetId, { includeArchived: true });
        if (!page.includeArchived && current.archived) continue;
        datasets.push(current);
        if (datasets.length === limit)
          return {
            datasets,
            nextCursor:
              index + 1 < localPage.datasets.length || localPage.nextCursor ? after : null,
          };
      }
      if (!localPage.nextCursor) return { datasets, nextCursor: null };
      if (
        localPage.nextCursor <= (page.after ?? "") ||
        localPage.nextCursor !== localPage.datasets.at(-1)?.datasetId
      )
        throw new Error("The Collection list changed. Reload it.");
      if (scannedPages === 3) return { datasets, nextCursor: localPage.nextCursor };
      after = localPage.nextCursor;
    }
  });
}

/**
 * A Collection on the server at `host`, as the window's page needs it: it says where it is, and refuses a
 * change from a page that still takes it for one on this computer. That page kept no copy of the change, so
 * a lost answer would lose it. The page reads the Collection again and sends the change after keeping it.
 */
export function onServer(data: OwnerDatasetData, host: string): OwnerDatasetData {
  const place = { kind: "server" as const, host };
  const refusing =
    <Input extends FromWindow, Result>(send: (input: Input) => Promise<Result>) =>
    async ({ onlyHere, ...input }: Input): Promise<Result> => {
      if (onlyHere)
        throw new NothingSent({
          code: "moved",
          message: `This Collection is on ${host} now. Try again.`,
        });
      return send(input as Input);
    };
  const { invokeMany } = data;
  return {
    ...data,
    inspect: async (datasetId, options) => ({
      ...(data.inspect
        ? await data.inspect(datasetId, options)
        : { dataset: await data.describe(datasetId, options) }),
      place,
    }),
    invoke: refusing((input) => data.invoke(input)),
    upload: refusing((input) => data.upload(input)),
    ...(invokeMany && { invokeMany: refusing((input) => invokeMany.call(data, input)) }),
  };
}

const unsent = new WeakSet<Error>();
/** Marks a failure to reach a Collection's server before anything was sent there, so a change knows nothing ran. */
export async function reachingServer<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof Error) unsent.add(error);
    throw error;
  }
}
export const failedBeforeServer = (error: unknown) => error instanceof Error && unsent.has(error);

/** Sends each Collection's work to the data `target` gives for it, and the list to `list`. */
export function routeEachDataset(
  target: (datasetId: string) => Promise<Parameters<typeof createDatasetAuthorityRouter>[0]>,
  list: OwnerDatasetData["list"],
): OwnerDatasetData {
  return {
    list,
    describe: async (datasetId, options) => (await target(datasetId)).describe(datasetId, options),
    deletionStatus: async (value) => {
      const authority = await target(value.datasetId);
      if (!authority.deletionStatus)
        throw new Error("Collection deletion status is unavailable. Update dohc and try again.");
      return authority.deletionStatus(value);
    },
    deletePreview: async (value) => {
      const authority = await target(value.datasetId);
      if (!authority.deletePreview)
        throw new Error("Collection deletion is unavailable. Update dohc and try again.");
      return authority.deletePreview(value);
    },
    deleteDataset: async (value) => {
      const authority = await target(value.datasetId);
      if (!authority.deleteDataset)
        throw new Error("Collection deletion is unavailable. Update dohc and try again.");
      return authority.deleteDataset(value);
    },
    lifecycle: async (value) => {
      const authority = await target(value.datasetId);
      if (!authority.lifecycle) throw new Error("Collection archive controls are unavailable.");
      return authority.lifecycle(value);
    },
    archive: async (value) => {
      const authority = await target(value.datasetId);
      if (!authority.archive) throw new Error("Collection archive controls are unavailable.");
      return authority.archive(value);
    },
    restore: async (value) => {
      const authority = await target(value.datasetId);
      if (!authority.restore) throw new Error("Collection restore controls are unavailable.");
      return authority.restore(value);
    },
    pendingAttempts: async (value) => {
      const authority = await target(value.datasetId);
      if (!authority.pendingAttempts) throw new Error("Pending submission review is unavailable.");
      return authority.pendingAttempts(value);
    },
    reconcileAttempt: async (value) => {
      const authority = await target(value.datasetId);
      if (!authority.reconcileAttempt) throw new Error("Pending submission review is unavailable.");
      return authority.reconcileAttempt(value);
    },
    cancelAttempt: async (value) => {
      const authority = await target(value.datasetId);
      if (!authority.cancelAttempt)
        throw new Error("Pending submission cancellation is unavailable.");
      return authority.cancelAttempt(value);
    },
    inspect: async (datasetId, options) => {
      const authority = await target(datasetId);
      return "inspect" in authority && authority.inspect
        ? authority.inspect(datasetId, options)
        : { dataset: await authority.describe(datasetId, options) };
    },
    historyRevision: async (value) => {
      const authority = await target(value.datasetId);
      if (!authority.historyRevision)
        throw new Error("Saved Collection rules are unavailable. Update the host and try again.");
      return authority.historyRevision(value);
    },
    history: async (value) => (await target(value.datasetId)).history(value),
    approvedArtifacts: async (datasetId) => (await target(datasetId)).approvedArtifacts(datasetId),
    approvedRules: async (datasetId, options) =>
      (await target(datasetId)).approvedRules(datasetId, options),
    prepareMigrationCandidate: async (value) => {
      const authority = await target(value.revision.datasetId);
      if (!authority.prepareMigrationCandidate)
        throw new Error("Collection rule changes are unavailable on this host.");
      return authority.prepareMigrationCandidate(value);
    },
    approveMigrationCandidate: async (value) => {
      const authority = await target(value.datasetId);
      if (!authority.approveMigrationCandidate)
        throw new Error("Collection rule changes are unavailable on this host.");
      return authority.approveMigrationCandidate(value);
    },
    migrationPreviewPage: async (value) => {
      const authority = await target(value.datasetId);
      if (!authority.migrationPreviewPage)
        throw new Error("Collection rule changes are unavailable on this host.");
      return authority.migrationPreviewPage(value);
    },
    discardMigrationCandidate: async (value) => {
      const authority = await target(value.datasetId);
      if (!authority.discardMigrationCandidate)
        throw new Error("Collection rule changes are unavailable on this host.");
      return authority.discardMigrationCandidate(value);
    },
    invoke: async (value) => (await target(value.datasetId)).invoke(value),
    invokeMany: async (value) => {
      const authority = await target(value.datasetId);
      if (!authority.invokeMany)
        throw new Error("Changing many records at once is unavailable for this Collection.");
      return authority.invokeMany(value);
    },
    upload: async (value) => (await target(value.datasetId)).upload(value),
    file: async (value) => (await target(value.datasetId)).file(value),
    permissions: async (value) => {
      const authority = await target(value.datasetId);
      if (!("permissions" in authority) || !authority.permissions)
        throw new Error("Collection permissions are unavailable.");
      return authority.permissions(value);
    },
    setGrant: async (value) => {
      const authority = await target(value.datasetId);
      if (!("setGrant" in authority) || !authority.setGrant)
        throw new Error(
          "This Collection is only on this computer. Move it to your server to give a person access.",
        );
      await authority.setGrant(value);
    },
    querySql: async (value) => {
      const authority = await target(value.datasetId);
      if (!authority.querySql)
        throw new Error(
          "Read-only SQL inspection needs a local Collection or a synced Collection copy on this computer.",
        );
      return authority.querySql(value);
    },
    trace: async (value) => {
      const authority = await target(value.datasetId);
      if (!authority.trace)
        throw new Error("Operation traces are unavailable for this Collection.");
      return authority.trace(value);
    },
  };
}
