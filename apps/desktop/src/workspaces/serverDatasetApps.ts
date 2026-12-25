import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  parseAppPublicationCandidate,
  type AppPublicationCandidate,
} from "@dohc/security-contract/app-publication";
import {
  AppBackendLimitError,
  parseAppBackendFile,
  parseAppBackendInvokeRequest,
  parseAppBackendUploadMeta,
} from "@dohc/security-contract/app-backend";
import {
  isAppBackendRuntimeError,
  type AppBackendRuntimeOptions,
  type JsonValue,
} from "@dohc/app-backend-runtime";
import {
  parseDatasetAttemptRequest,
  parseDatasetAttemptResult,
} from "@dohc/security-contract/dataset-attempts";
import type { ApprovalAgent } from "@dohc/security-contract/approval-provenance";
import type { AppApprover } from "./appApproval";
import {
  parseDatasetDescription,
  parseDatasetRevision,
  type DatasetDescription,
  type DatasetRevision,
} from "@dohc/security-contract/dataset";
import type { AppOpenCollectionRequest } from "@dohc/app-browser/host-actions";
import {
  CollectionServerUnreachableError,
  isDatasetServerNotFound,
  readDatasetServerError,
} from "../ipc/errorWords";
import { APP_PUBLICATION_LIMITS } from "./ownerAppPublication";
import type { LocalAppPrepared, LocalAppRow, LocalAppStore } from "./localAppStore";
import {
  LocalAppConflictError,
  LocalAppRateLimitError,
  LocalAppUnavailableError,
  type AppPreviewVisitor,
  type LocalAppAction,
} from "./localAppLaunch";
import {
  createSyncedVisitorPreview,
  PREVIEW_UNAVAILABLE,
  type SyncedVisitorPreviewSeed,
} from "./syncedVisitorPreview";
import { PREVIEW_READ_ONLY } from "./localPreviewStore";
import type { AppDatasetCapability } from "@dohc/security-contract/app-publication";
import type { LocalDatasetAgent } from "./localDatasetHost";
import {
  datasetCapabilitiesOf,
  selectDatasetCapability,
  type DatasetAppKind,
} from "./localDatasetApps";

const serverCapabilities = (candidate: AppPublicationCandidate) =>
  candidate.capabilities.length === 0 && candidate.external ? [] : datasetCapabilitiesOf(candidate);

/** The owner's server, which holds a syncing workspace's Collections. */
export interface ServerCollectionsTransport {
  /** Creates a Collection with rules approved on this computer. The same rules again return the same Collection. */
  activate(
    input: {
      revision: DatasetRevision;
      schemaSql: string;
      operationSource: string;
      approvalAgent?: ApprovalAgent | null;
    },
    signal?: AbortSignal,
  ): Promise<DatasetRevision>;
  /** Approves the app over its Collection on the server, which checks it against the Collection's rules. */
  approve(
    candidate: AppPublicationCandidate,
    signal: AbortSignal,
  ): Promise<{ publicationId: string; authorityRevision: number }>;
  withdraw(datasetId: string, publicationId: string, signal?: AbortSignal): Promise<void>;
  /** One of the app's requests, which the server runs as the app. */
  request(
    publicationId: string,
    action: "invoke" | "attempt" | "upload" | "file" | "external",
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown>;
  /** The owner's own request to a Collection, as `invoke` or `file`. Only a version preview's reads use it. */
  owner(
    datasetId: string,
    route: "invoke" | "file",
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown>;
  /** The Collection as the owner sees it, from the rules the server approved last. */
  describe(datasetId: string, signal?: AbortSignal): Promise<DatasetDescription>;
  /** Whether the server still accepts this app's pinned binding under the Collection's current rules. */
  isBindingCompatible?(
    datasetId: string,
    publicationId: string,
    binding: { revision: number; revisionSha256: string },
    signal?: AbortSignal,
  ): Promise<boolean>;
}

/** The owner's server's Collection routes this computer uses, over one way to send it a request. */
export function createServerCollectionsTransport(
  workspaceId: string,
  /** With `bytes`, sends them as the body and `body` as their metadata. */
  post: (path: string, body: unknown, signal?: AbortSignal, bytes?: Uint8Array) => Promise<unknown>,
  get: (path: string, signal?: AbortSignal) => Promise<unknown>,
): ServerCollectionsTransport {
  const workspacePath = `/sync/${encodeURIComponent(workspaceId)}`;
  const dataset = (datasetId: string) =>
    `${workspacePath}/datasets/${encodeURIComponent(datasetId)}`;
  const binding = (datasetId: string) => `${dataset(datasetId)}/binding`;
  return {
    async activate({ revision, schemaSql, operationSource, approvalAgent }, signal) {
      const value = await post(
        `${dataset(revision.datasetId)}/activate`,
        { revision, schemaSql, operationSource, ...(approvalAgent ? { approvalAgent } : {}) },
        signal,
      );
      const approved = parseDatasetRevision(value);
      if (approved.revisionSha256 !== revision.revisionSha256)
        throw new Error("The server answered the Collection's creation unexpectedly.");
      return approved;
    },
    async approve(candidate, signal) {
      if (
        (candidate.capabilities.length === 0 && !candidate.external) ||
        candidate.capabilities.some((capability) => capability.kind !== "dataset")
      )
        throw new Error("Choose an app connected to a Collection.");
      const capabilities = serverCapabilities(candidate);
      const path =
        capabilities.length === 1
          ? binding(capabilities[0]!.datasetId)
          : `${workspacePath}/local-apps`;
      const value = await post(path, { localApp: candidate }, signal);
      const { publicationId, authorityRevision } = (value ?? {}) as Record<string, unknown>;
      if (
        typeof publicationId !== "string" ||
        !/^[0-9a-f]{64}$/.test(publicationId) ||
        typeof authorityRevision !== "number" ||
        !Number.isSafeInteger(authorityRevision) ||
        authorityRevision < 1
      )
        throw new Error("The server answered the app approval unexpectedly.");
      return { publicationId, authorityRevision };
    },
    async withdraw(datasetId, publicationId, signal) {
      await post(
        datasetId ? binding(datasetId) : `${workspacePath}/local-apps`,
        { publicationId, enabled: false },
        signal,
      );
    },
    request: (publicationId, action, { bytes, ...body }, signal) =>
      post(
        `${workspacePath}/app-publications/${encodeURIComponent(publicationId)}/backend/${action}`,
        body,
        signal,
        bytes as Uint8Array | undefined,
      ),
    owner: (datasetId, route, body, signal) => post(`${dataset(datasetId)}/${route}`, body, signal),
    async describe(datasetId, signal) {
      const result = parseDatasetDescription(await get(dataset(datasetId), signal));
      if (result.datasetId !== datasetId)
        throw new Error("The server returned a different Collection.");
      return result;
    },
    async isBindingCompatible(datasetId, publicationId, expected, signal) {
      let after: string | undefined;
      for (;;) {
        const query =
          after === undefined ? "?limit=100" : `?limit=100&after=${encodeURIComponent(after)}`;
        const page = (await get(`${dataset(datasetId)}/permissions${query}`, signal)) as {
          permissions?: Array<{
            kind?: unknown;
            principal?: unknown;
            current?: unknown;
            metadata?: { revision?: unknown; revisionSha256?: unknown };
          }>;
          nextCursor?: unknown;
        } | null;
        const entries = Array.isArray(page?.permissions) ? page.permissions : [];
        for (const entry of entries) {
          if (entry.kind === "app" && entry.principal === publicationId) {
            return (
              entry.current === true &&
              entry.metadata?.revision === expected.revision &&
              entry.metadata?.revisionSha256 === expected.revisionSha256
            );
          }
          if (entry.kind !== "app") return false;
        }
        if (typeof page?.nextCursor !== "string" || !page.nextCursor) return false;
        after = page.nextCursor;
      }
    },
  };
}

/** The id of an app approved on this computer over Collections, the same for the same candidate. */
export const localDatasetAppId = (workspaceId: string, candidate: AppPublicationCandidate) =>
  createHash("sha256")
    .update(JSON.stringify(["dohc-local-dataset-app-v1", workspaceId, candidate]))
    .digest("hex");

/** How long a withdrawal that could not reach the server waits before it goes again. */
const WITHDRAWAL_RETRY_MS = 10_000,
  APPROVAL_TIMEOUT_MS = 35_000,
  MAX_RELAY_CONCURRENT = 3;

export interface ServerOwnerDatasetCopy {
  readIfReady(input: {
    datasetId: string;
    revision: number;
    revisionSha256: string;
    operationId: string;
    input: JsonValue;
    /** Whether the app names fields. */
    fieldNames?: true;
    minRevision?: number;
    signal: AbortSignal;
  }): Promise<{ result: unknown; revision: number; replayed: boolean; profile?: "bulk" } | null>;
  /** Whether the Collection's copy is live, unarchived, and at the app's revision. */
  isReady(input: {
    datasetId: string;
    revision: number;
    revisionSha256: string;
    signal: AbortSignal;
  }): Promise<boolean>;
  previewSeed?(input: {
    datasetId: string;
    revision: number;
    revisionSha256: string;
    fieldNames?: true;
    signal: AbortSignal;
  }): Promise<SyncedVisitorPreviewSeed | null>;
  noteServerWrite(datasetId: string, revision?: number): void;
}

export function classifyServerError(error: unknown, signal?: AbortSignal): unknown {
  if (signal?.aborted) return signal.reason;
  if (
    isAppBackendRuntimeError(error) ||
    error instanceof AppBackendLimitError ||
    error instanceof RangeError ||
    error instanceof LocalAppUnavailableError ||
    error instanceof LocalAppRateLimitError ||
    error instanceof LocalAppConflictError ||
    isDatasetServerNotFound(error)
  )
    return error;
  const message = error instanceof Error ? error.message : "Collection server request failed.";
  const info = readDatasetServerError(error);
  if (info?.status === 429)
    return new LocalAppRateLimitError(message, info.retryAfterMs, { cause: error });
  if (info && info.status >= 500) return new LocalAppUnavailableError(message, { cause: error });
  if (info?.status === 409) return new LocalAppConflictError(message, { cause: error });
  if (
    error instanceof CollectionServerUnreachableError ||
    error instanceof TypeError ||
    (error instanceof Error && error.name === "TimeoutError")
  )
    return new LocalAppUnavailableError(message, { cause: error });
  return error;
}

/** Waits for `work` until `signal` stops the wait; `work` itself goes on. */
function until<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/**
 * Apps approved on this computer over Collections on the workspace's server.
 * This computer keeps each approval; the server keeps it too, and runs the
 * app's work as the app, within it. The checks here only refuse early in the
 * words this computer's store uses; the server's are the ones that hold.
 */
export function createServerDatasetApps(options: {
  store: LocalAppStore;
  workspaceId: string;
  assertCurrent(): void;
  agentRun(): LocalDatasetAgent | null;
  server: Omit<ServerCollectionsTransport, "activate">;
  preview?: boolean;
  /** Aborts when the workspace closes. */
  lifetime: AbortSignal;
  datasetRevision?(datasetId: string): number;
  subscribeDatasets?(datasetIds: readonly string[], onWake: () => void): () => void;
  onDatasetRevision?(datasetId: string, revision: number): void;
  ownerCopy?(): ServerOwnerDatasetCopy | null;
  runtime?: AppBackendRuntimeOptions;
  compile?(source: string, path: string, signal: AbortSignal): Promise<string>;
}): DatasetAppKind & {
  close(): Promise<void>;
  releaseVisitorPreview(sessionId: string): void;
  external(
    publicationId: string,
    input: { authorityRevision: number; operation: string; input: unknown },
    signal: AbortSignal,
  ): Promise<unknown>;
} {
  // The server's approval revision for each app this computer approved, once the server has it.
  const approvals = new Map<string, Promise<number>>();
  const visitorPreview = createSyncedVisitorPreview({
    ownerCopy: options.ownerCopy,
    runtime: options.runtime,
    compile: options.compile,
    assertCurrent: options.assertCurrent,
    lifetime: options.lifetime,
  });
  const declared = (row: LocalAppRow) => serverCapabilities(row.candidate);
  // Each app's approvals and withdrawal on their way to the server. The server keeps whichever reaches it last, so
  // an approval and a withdrawal of the same app never go at once:
  // - `approving` holds each approval until the server has answered it and this computer has committed it or given
  //   it up. A withdrawal goes once none is left, and only if this computer has not approved the app again.
  // - `sending` is the withdrawal on its way. An approval goes once the server has answered it.
  // - While `withdrawing`, a withdrawal that failed waits to go again; `wake` sends it at once.
  interface ServerWork {
    approving: Set<Promise<unknown>>;
    sending?: Promise<void>;
    withdrawing?: boolean;
    wake?: AbortController;
  }
  const work = new Map<string, ServerWork>();
  const workOf = (publicationId: string) => {
    let found = work.get(publicationId);
    if (!found) work.set(publicationId, (found = { approving: new Set() }));
    return found;
  };
  const done = (publicationId: string, found: ServerWork) => {
    if (!found.approving.size && !found.withdrawing) work.delete(publicationId);
  };
  // Everything still on its way, which closing waits for once the lifetime has stopped it.
  const owned = new Set<Promise<unknown>>();
  const own = (task: Promise<unknown>) => {
    owned.add(task);
    void task.then(() => owned.delete(task));
  };
  const approve = <T>(
    publicationId: string,
    candidate: AppPublicationCandidate,
    signal: AbortSignal,
    then: (approved: { publicationId: string; authorityRevision: number }) => T,
    requestSignal: AbortSignal = options.lifetime,
  ): Promise<T> => {
    const found = workOf(publicationId);
    let sent: Promise<unknown> | undefined;
    const result = (async () => {
      const stop = AbortSignal.any([signal, options.lifetime]);
      while (found.sending) await until(found.sending, stop);
      stop.throwIfAborted();
      // A request already sent can still reach the server after its caller stops waiting, so it goes for the
      // workspace's lifetime, and counts as on its way until the server answers or the workspace closes.
      const request = options.server.approve(candidate, requestSignal);
      sent = request;
      return then(await until(request, stop));
    })();
    const settled = () => sent && until(sent, options.lifetime);
    const finished = result.then(settled, settled).catch(() => undefined);
    found.approving.add(finished);
    own(finished);
    void finished.then(() => {
      found.approving.delete(finished);
      done(publicationId, found);
    });
    return result;
  };
  function current(id: string, expected?: number) {
    const row = options.store.row(id, expected);
    return { row, capabilities: declared(row) };
  }
  const slots = new Map<string, { active: number; queue: Array<() => void> }>(),
    minRevisions = new Map<string, number>();
  const withSlot = async <T>(
    key: string,
    signal: AbortSignal | undefined,
    work: () => Promise<T>,
  ): Promise<T> => {
    const stop = signal ? AbortSignal.any([signal, options.lifetime]) : options.lifetime;
    stop.throwIfAborted();
    let slot = slots.get(key);
    if (!slot) slots.set(key, (slot = { active: 0, queue: [] }));
    if (slot.active < MAX_RELAY_CONCURRENT) slot.active++;
    else {
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          stop.removeEventListener("abort", abort);
          resolve();
        };
        const abort = () => {
          const i = slot!.queue.indexOf(wake);
          if (i >= 0) slot!.queue.splice(i, 1);
          reject(stop.reason);
        };
        slot!.queue.push(wake);
        stop.addEventListener("abort", abort, { once: true });
      });
    }
    try {
      stop.throwIfAborted();
      return await work();
    } finally {
      const next = slot.queue.shift();
      if (next) next();
      else if (--slot.active === 0) slots.delete(key);
    }
  };
  const callServer = <T>(key: string, signal: AbortSignal | undefined, work: () => Promise<T>) =>
    withSlot(key, signal, work).catch((error: unknown) => {
      throw classifyServerError(error, signal);
    });
  // The server learns of an approval when the app first reaches it, as after a restart.
  const serverRevision = (row: LocalAppRow, signal?: AbortSignal) => {
    let revision = approvals.get(row.publicationId);
    if (!revision) {
      const approvalSignal = AbortSignal.any([
        options.lifetime,
        AbortSignal.timeout(APPROVAL_TIMEOUT_MS),
      ]);
      revision = approve(
        row.publicationId,
        row.candidate,
        approvalSignal,
        (approved) => {
          if (approved.publicationId !== row.publicationId)
            throw new Error("Invalid app approval.");
          return approved.authorityRevision;
        },
        approvalSignal,
      );
      approvals.set(row.publicationId, revision);
      revision.catch(() => {
        if (approvals.get(row.publicationId) === revision) approvals.delete(row.publicationId);
      });
    }
    return signal ? until(revision, signal) : revision;
  };
  const approvedHere = (publicationId: string) => {
    try {
      current(publicationId);
      return true;
    } catch {
      return false;
    }
  };
  // A withdrawal that cannot reach the server goes again while the workspace is open, until the server takes it
  // or this computer approves the app again.
  const withdraw = (row: LocalAppRow) => {
    approvals.delete(row.publicationId);
    visitorPreview.releasePublication(row.publicationId);
    const found = workOf(row.publicationId);
    if (found.withdrawing) {
      found.wake?.abort();
      return;
    }
    found.withdrawing = true;
    const lifetime = options.lifetime;
    own(
      (async () => {
        while (!lifetime.aborted) {
          while (found.approving.size) await Promise.all(found.approving);
          if (lifetime.aborted || approvedHere(row.publicationId)) break;
          const request = options.server.withdraw(row.resourceId, row.publicationId, lifetime);
          const clear = () => {
            found.sending = undefined;
          };
          found.sending = request.then(clear, clear);
          try {
            await until(request, lifetime);
            break;
          } catch (error) {
            // The server holds no such app or Collection.
            if (isDatasetServerNotFound(error)) break;
          }
          found.wake = new AbortController();
          await delay(WITHDRAWAL_RETRY_MS, undefined, {
            signal: AbortSignal.any([lifetime, found.wake.signal]),
          }).catch(() => undefined);
        }
        found.withdrawing = false;
        done(row.publicationId, found);
      })(),
    );
  };
  async function send(
    publicationId: string,
    expected: number,
    action: "invoke" | "attempt" | "upload" | "file" | "external",
    body: Record<string, unknown>,
    signal?: AbortSignal,
    slotKey?: string,
    onCommitted?: (result: unknown) => void,
  ) {
    signal?.throwIfAborted();
    const { row } = current(publicationId, expected);
    const sent = async () => {
      const authorityRevision = await serverRevision(row, signal);
      // The owner may have withdrawn the app while the server approved it.
      const run = () => {
        current(publicationId, expected);
        return options.server.request(
          publicationId,
          action,
          { ...body, authorityRevision },
          signal,
        );
      };
      current(publicationId, expected);
      return slotKey ? withSlot(slotKey, signal, run) : run();
    };
    // The server forgets an approval another of the owner's computers replaced. Nothing ran, so approve it again once,
    // unless the owner withdrew it here: that withdrawal may be what the server answered.
    const result = await sent()
      .catch((error: unknown) => {
        if (!isDatasetServerNotFound(error)) throw error;
        signal?.throwIfAborted();
        current(publicationId, expected);
        approvals.delete(publicationId);
        return sent();
      })
      .catch((error: unknown) => {
        throw classifyServerError(error, signal);
      });
    onCommitted?.(result);
    signal?.throwIfAborted();
    current(publicationId, expected);
    return result;
  }
  async function ownerRead(
    publicationId: string,
    expected: number,
    cap: AppDatasetCapability,
    operationId: string,
    input: { input: unknown; idempotencyKey: string },
    signal?: AbortSignal,
  ) {
    current(publicationId, expected);
    const { catchUp: _, ...result } = (await callServer(cap.datasetId, signal, () => {
      current(publicationId, expected);
      return options.server.owner(
        cap.datasetId,
        "invoke",
        {
          revision: cap.revision,
          revisionSha256: cap.revisionSha256,
          operationId,
          input: input.input,
          idempotencyKey: input.idempotencyKey,
        },
        signal,
      );
    })) as Record<string, unknown>;
    signal?.throwIfAborted();
    current(publicationId, expected);
    return result;
  }
  async function previewFile(
    publicationId: string,
    input: { authorityRevision: number; input: unknown; idempotencyKey: string; dataset?: string },
    operationId: string,
    fileId: string,
    signal?: AbortSignal,
  ) {
    const cap = selectDatasetCapability(
      current(publicationId, input.authorityRevision).capabilities,
      input.dataset,
    );
    const read = await ownerRead(
      publicationId,
      input.authorityRevision,
      cap,
      operationId,
      input,
      signal,
    );
    const granted = read.result as Record<string, unknown> | null;
    if (
      !granted ||
      typeof granted !== "object" ||
      Object.keys(granted).length !== 1 ||
      granted.fileId !== fileId
    )
      throw new Error("This action does not grant access to the file.");
    const reply = (await callServer(cap.datasetId, signal, () => {
      current(publicationId, input.authorityRevision);
      return options.server.owner(
        cap.datasetId,
        "file",
        { revision: cap.revision, revisionSha256: cap.revisionSha256, fileId },
        signal,
      );
    })) as Record<string, unknown> | null;
    current(publicationId, input.authorityRevision);
    if (!reply || !(reply.bytes instanceof Uint8Array))
      throw new Error("Invalid Collection file response.");
    const file = parseAppBackendFile(reply.file);
    const { bytes } = reply;
    if (bytes.byteLength !== file.byteLength || file.fileId !== fileId)
      throw new Error("Invalid Collection file response.");
    return { file, bytes };
  }
  const readLocalCopy = async (
    copy: ServerOwnerDatasetCopy,
    publicationId: string,
    authorityRevision: number,
    capabilities: readonly AppDatasetCapability[],
    cap: AppDatasetCapability,
    operationId: string,
    input: JsonValue,
    signal: AbortSignal | undefined,
    fallback: () => Promise<unknown>,
  ) => {
    try {
      const floor = minRevisions.get(cap.datasetId);
      const stop = signal ? AbortSignal.any([signal, options.lifetime]) : options.lifetime;
      // The server stops an app once any of its Collections is archived, deleted, or changed, so a local read waits
      // for every one of them to be live here too.
      const siblings = await Promise.all(
        capabilities
          .filter((other) => other !== cap)
          .map((other) =>
            copy.isReady({
              datasetId: other.datasetId,
              revision: other.revision,
              revisionSha256: other.revisionSha256,
              signal: stop,
            }),
          ),
      );
      const local = siblings.every(Boolean)
        ? await copy.readIfReady({
            datasetId: cap.datasetId,
            revision: cap.revision,
            revisionSha256: cap.revisionSha256,
            operationId,
            input,
            ...(cap.fieldNames ? { fieldNames: true } : {}),
            ...(floor !== undefined ? { minRevision: floor } : {}),
            signal: stop,
          })
        : null;
      if (local !== null) {
        signal?.throwIfAborted();
        current(publicationId, authorityRevision);
        if (
          floor !== undefined &&
          local.revision >= floor &&
          minRevisions.get(cap.datasetId) === floor
        )
          minRevisions.delete(cap.datasetId);
        return local;
      }
    } catch (error) {
      if (
        signal?.aborted ||
        options.lifetime.aborted ||
        isAppBackendRuntimeError(error) ||
        error instanceof AppBackendLimitError ||
        error instanceof RangeError
      )
        throw error;
    }
    return fallback();
  };
  const operation = (publicationId: string, expected: number, name: string, dataset?: string) => {
    const cap = selectDatasetCapability(current(publicationId, expected).capabilities, dataset);
    return { cap, found: cap.operations.find((candidate) => candidate.name === name) };
  };
  return {
    current,
    async checkBrowserPublication(publicationId: string, authorityRevision: number) {
      current(publicationId, authorityRevision);
    },
    /** The app's Collection, when one of its operations uses the table under the server's current rules and the server still accepts the app's binding. */
    async collectionForTable(
      publicationId: string,
      authorityRevision: number,
      input: AppOpenCollectionRequest,
      signal: AbortSignal,
    ): Promise<string | null> {
      if (options.preview) return null;
      const cap = selectDatasetCapability(
        current(publicationId, authorityRevision).capabilities,
        input.dataset,
      );
      const approved = await callServer(cap.datasetId, signal, () =>
        options.server.describe(cap.datasetId, signal),
      );
      current(publicationId, authorityRevision);
      const sameRevision =
        approved.revision === cap.revision && approved.revisionSha256 === cap.revisionSha256;
      const compatible =
        sameRevision ||
        (approved.revision > cap.revision &&
          options.server.isBindingCompatible !== undefined &&
          (await callServer(cap.datasetId, signal, () =>
            options.server.isBindingCompatible!(
              cap.datasetId,
              publicationId,
              { revision: cap.revision, revisionSha256: cap.revisionSha256 },
              signal,
            ),
          )));
      current(publicationId, authorityRevision);
      return compatible &&
        approved.operations.some(
          ({ tableId, operationId }) =>
            tableId === input.table && cap.operations.some((op) => op.operationId === operationId),
        )
        ? cap.datasetId
        : null;
    },
    async activate(
      prepared: LocalAppPrepared,
      signal: AbortSignal,
      by: AppApprover,
      expectedAuthorityRevision?: number,
    ) {
      options.assertCurrent();
      signal.throwIfAborted();
      const candidate = parseAppPublicationCandidate(prepared.candidate, APP_PUBLICATION_LIMITS);
      if (
        candidate.capabilities.length === 0 ||
        candidate.capabilities.some((capability) => capability.kind !== "dataset")
      )
        throw new Error("Choose an app connected to a Collection.");
      const capabilities = datasetCapabilitiesOf(candidate);
      const resourceId = capabilities.length === 1 ? capabilities[0]!.datasetId : "";
      const publicationId = localDatasetAppId(options.workspaceId, candidate);
      if (expectedAuthorityRevision !== undefined)
        options.store.assertRootRevision(candidate.appRoot, expectedAuthorityRevision);
      if (options.preview)
        return options.store.activate(
          { kind: "dataset", resourceId, publicationId, prepared, by },
          signal,
          (_existing, _displaced, commit) => commit(),
        );
      const commitLocal = () =>
        options.store.activate(
          {
            kind: "dataset",
            resourceId,
            publicationId,
            prepared,
            by,
            expectedAuthorityRevision,
          },
          signal,
          (existing, displaced, commit) => {
            commit();
            if (existing && existing.publicationId !== publicationId) withdraw(existing);
            if (displaced?.kind === "unconnected" && displaced.candidate.external)
              withdraw(displaced);
          },
        );
      return approve(publicationId, candidate, signal, (approved) => {
        if (approved.publicationId !== publicationId) throw new Error("Invalid app approval.");
        try {
          const committed = commitLocal();
          approvals.set(publicationId, Promise.resolve(approved.authorityRevision));
          return committed;
        } catch (error) {
          if (!approvedHere(publicationId))
            withdraw({
              kind: "dataset",
              publicationId,
              appRoot: candidate.appRoot,
              resourceId,
              authorityRevision: approved.authorityRevision,
              candidate,
              storageBytes: 0,
              active: false,
            });
          throw error;
        }
      });
    },
    external: (publicationId, input, signal) =>
      send(
        publicationId,
        input.authorityRevision,
        "external",
        { operation: input.operation, input: input.input },
        signal,
      ),
    withdrawBinding(value: LocalAppRow, commit: () => void) {
      commit();
      visitorPreview.releasePublication(value.publicationId);
      if (!options.preview) withdraw(value);
    },
    releaseVisitorPreview(sessionId: string) {
      visitorPreview.release(sessionId);
    },
    /** Waits for the work on its way to the server, once the lifetime has stopped it. */
    async close() {
      visitorPreview.close();
      while (owned.size) await Promise.all(owned);
    },
    describe(value: LocalAppRow) {
      let active = false;
      try {
        current(value.publicationId, value.authorityRevision);
        active = true;
      } catch {}
      const capabilities = declared(value);
      return {
        publicationId: value.publicationId,
        authorityRevision: value.authorityRevision,
        appRoot: value.appRoot,
        sourceRevision: value.candidate.sourceRevision,
        ...(capabilities.length === 1
          ? { datasetCapability: capabilities[0]! }
          : { datasetCapabilities: capabilities }),
        approved: options.store.held(value),
        active,
      };
    },
    request(
      publicationId: string,
      action: LocalAppAction,
      raw: unknown,
      signal?: AbortSignal,
      activated = false,
      visitor?: AppPreviewVisitor,
    ): Promise<unknown> {
      if (visitor) {
        if (options.preview) throw new Error(PREVIEW_READ_ONLY);
        const rawRevision =
          raw && typeof raw === "object" && "authorityRevision" in raw
            ? (raw as { authorityRevision?: unknown }).authorityRevision
            : undefined;
        const { capabilities } = current(
          publicationId,
          typeof rawRevision === "number" && Number.isSafeInteger(rawRevision)
            ? rawRevision
            : undefined,
        );
        return visitorPreview.request(publicationId, capabilities, action, raw, visitor, signal);
      }
      if (action === "list" || action === "create")
        throw new Error("This app is not approved for document Collection access.");
      if (options.preview && (action === "attempt" || action === "upload"))
        throw new Error(PREVIEW_READ_ONLY);
      if (action === "attempt") {
        if (!raw || typeof raw !== "object" || Array.isArray(raw))
          throw new Error("Invalid pending submission request.");
        const {
          authorityRevision,
          operation: name,
          dataset,
          ...request
        } = raw as Record<string, unknown>;
        const parsed = parseDatasetAttemptRequest(request);
        const identity = parseAppBackendInvokeRequest({
          authorityRevision,
          operation: name,
          input: {},
          idempotencyKey: "attempt",
          ...(Object.hasOwn(raw, "dataset") ? { dataset } : {}),
        });
        const { cap, found } = operation(
          publicationId,
          identity.authorityRevision,
          identity.operation,
          identity.dataset,
        );
        if (!found || found.readOnly) throw new Error("This action is not approved for the app.");
        return send(
          publicationId,
          identity.authorityRevision,
          "attempt",
          {
            operation: identity.operation,
            ...(identity.dataset === undefined ? {} : { dataset: identity.dataset }),
            ...parsed,
          },
          signal,
          cap.datasetId,
        ).then((value) => parseDatasetAttemptResult(value, parsed.action));
      }
      if (action === "upload") {
        if (
          !raw ||
          typeof raw !== "object" ||
          Array.isArray(raw) ||
          !("bytes" in raw) ||
          !(raw.bytes instanceof Uint8Array)
        )
          throw new Error("Invalid app upload.");
        const { bytes, ...meta } = raw as Record<string, unknown> & { bytes: Uint8Array };
        const { authorityRevision, ...upload } = parseAppBackendUploadMeta(meta);
        if (upload.byteLength !== bytes.byteLength) throw new Error("Invalid app upload.");
        const cap = selectDatasetCapability(
          current(publicationId, authorityRevision).capabilities,
          upload.dataset,
        );
        if (!cap.operations.some((candidate) => !candidate.readOnly))
          throw new Error("This app cannot upload files.");
        return send(
          publicationId,
          authorityRevision,
          "upload",
          { ...upload, bytes },
          signal,
          cap.datasetId,
        );
      }
      const { authorityRevision, ...input } = parseAppBackendInvokeRequest(raw, "bulk");
      const { capabilities } = current(publicationId, authorityRevision);
      const cap = selectDatasetCapability(capabilities, input.dataset);
      const found = cap.operations.find(
        (c) => c.name === input.operation && (action !== "query" || c.readOnly),
      );
      if (!found) throw new Error("This action is not approved for the app.");
      const sendServer = () => {
        if (options.preview) {
          if (!found.readOnly) throw new Error(PREVIEW_READ_ONLY);
          // The server runs this as the owner's own request, which names no fields. The copy here reads the app's names.
          if (cap.fieldNames) throw new LocalAppUnavailableError(PREVIEW_UNAVAILABLE);
          return ownerRead(publicationId, authorityRevision, cap, found.operationId, input, signal);
        }
        // While an agent run is active, a change is the run's, unless a person's
        // click or key press in the app started it, as dohc's bootstrap reports.
        const run = activated ? null : options.agentRun();
        return send(
          publicationId,
          authorityRevision,
          "invoke",
          {
            ...input,
            ...(action === "query" ? { readOnly: true } : {}),
            ...(run
              ? {
                  agent:
                    run.agentId === undefined
                      ? { depth: run.depth }
                      : { depth: run.depth, agentId: run.agentId },
                }
              : {}),
          },
          signal,
          cap.datasetId,
          found.readOnly
            ? undefined
            : (result) => {
                const rev =
                  result && typeof result === "object"
                    ? (result as Record<string, unknown>).revision
                    : undefined;
                const revision =
                  typeof rev === "number" && Number.isSafeInteger(rev) ? rev : undefined;
                if (revision !== undefined) {
                  minRevisions.set(
                    cap.datasetId,
                    Math.max(minRevisions.get(cap.datasetId) ?? 0, revision),
                  );
                  options.onDatasetRevision?.(cap.datasetId, revision);
                }
                options.ownerCopy?.()?.noteServerWrite(cap.datasetId, revision);
              },
        );
      };
      // Each Collection has its own copy, held to its own write floor.
      const copy = found.readOnly ? options.ownerCopy?.() : null;
      return copy
        ? readLocalCopy(
            copy,
            publicationId,
            authorityRevision,
            capabilities,
            cap,
            found.operationId,
            input.input,
            signal,
            sendServer,
          )
        : sendServer();
    },
    datasetRevisions: (publicationId: string, expected: number, visitor?: AppPreviewVisitor) => {
      const { capabilities } = current(publicationId, expected);
      if (visitor)
        return visitorPreview.datasetRevisions(publicationId, expected, capabilities, visitor);
      return Object.fromEntries(
        capabilities.map((cap) => [cap.alias ?? "", options.datasetRevision?.(cap.datasetId) ?? 0]),
      );
    },
    subscribeDatasetChanges: (
      publicationId: string,
      expected: number,
      onWake: () => void,
      visitor?: AppPreviewVisitor,
    ) => {
      const { capabilities } = current(publicationId, expected);
      if (visitor)
        return visitorPreview.subscribeDatasetChanges(
          publicationId,
          expected,
          capabilities,
          visitor,
          onWake,
        );
      return (
        options.subscribeDatasets?.(
          capabilities.map((cap) => cap.datasetId),
          onWake,
        ) ?? (() => {})
      );
    },
    readBrowserFile(
      publicationId: string,
      raw: {
        authorityRevision: number;
        fileId: string;
        operation: string;
        input: unknown;
        dataset?: string;
      },
      signal?: AbortSignal,
      visitor?: AppPreviewVisitor,
    ): Promise<unknown> {
      if (visitor) {
        if (options.preview) return Promise.reject(new Error(PREVIEW_READ_ONLY));
        const { capabilities } = current(publicationId, raw.authorityRevision);
        return visitorPreview.readBrowserFile(publicationId, capabilities, raw, visitor, signal);
      }
      const input = parseAppBackendInvokeRequest({
        authorityRevision: raw.authorityRevision,
        operation: raw.operation,
        input: raw.input,
        idempotencyKey: "file-read",
        ...(raw.dataset === undefined ? {} : { dataset: raw.dataset }),
      });
      const { cap, found } = operation(
        publicationId,
        input.authorityRevision,
        input.operation,
        input.dataset,
      );
      if (
        !found?.readOnly ||
        typeof raw.fileId !== "string" ||
        !/^[A-Za-z0-9_-]{16,128}$/.test(raw.fileId)
      )
        return Promise.reject(new Error("Choose an approved read action for this file."));
      if (options.preview)
        return previewFile(publicationId, input, found.operationId, raw.fileId, signal);
      return send(
        publicationId,
        input.authorityRevision,
        "file",
        {
          fileId: raw.fileId,
          operation: input.operation,
          input: input.input,
          ...(input.dataset === undefined ? {} : { dataset: input.dataset }),
        },
        signal,
        cap.datasetId,
      ).then((reply) => {
        // readDatasetResponse checked the bytes against `file`.
        const { file, bytes } = (reply ?? {}) as { file?: unknown; bytes?: unknown };
        if (!(bytes instanceof Uint8Array)) throw new Error("Invalid Collection file response.");
        return { file: parseAppBackendFile(file), bytes };
      });
    },
  };
}
