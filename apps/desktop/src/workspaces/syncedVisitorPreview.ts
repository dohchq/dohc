import { createHash, randomBytes } from "node:crypto";
import {
  AppBackendRuntimeError,
  evaluateAppOperation,
  type AppBackendRuntimeOptions,
  type JsonValue,
} from "@dohc/app-backend-runtime";
import { missingUndo } from "@dohc/app-backend-runtime/dataset-host";
import { orderedRequestIds } from "@dohc/app-backend-runtime/supervisor";
import {
  appBackendFileSignatureMatches,
  parseAppBackendInvokeRequest,
  parseAppBackendUploadMeta,
  type AppBackendFile,
} from "@dohc/security-contract/app-backend";
import {
  parseDatasetAttemptRequest,
  type DatasetAttemptResult,
  type DatasetPendingAttempt,
} from "@dohc/security-contract/dataset-attempts";
import type { AppDatasetCapability } from "@dohc/security-contract/app-publication";
import type { DatasetRevision } from "@dohc/security-contract/dataset";
import {
  LocalAppConflictError,
  LocalAppUnavailableError,
  type AppPreviewVisitor,
  type LocalAppAction,
} from "./localAppLaunch";
import { selectDatasetCapability } from "./localDatasetApps";

export interface SyncedVisitorPreviewSeed {
  snapshotBytes: Uint8Array;
  revision: DatasetRevision;
  schemaSql: string;
  operationSource: string;
}

export interface SyncedVisitorPreviewSource {
  previewSeed?(input: {
    datasetId: string;
    revision: number;
    revisionSha256: string;
    signal: AbortSignal;
  }): Promise<SyncedVisitorPreviewSeed | null>;
}

const MAX_PREVIEW_SESSIONS = 16;
const MAX_PREVIEW_FILES_PER_DATASET = 64;
const PREVIEW_UNAVAILABLE =
  "Visitor preview needs this Collection's local copy to finish syncing. Try again in a moment.";

type PreviewDatasetState = {
  datasetId: string;
  revision: DatasetRevision;
  compiledSource: string;
  currentDb: Uint8Array;
  dbRevision: number;
  chain: Promise<void>;
  receipts: Map<
    string,
    {
      payloadSha256: string;
      response: { result: JsonValue; revision: number; replayed: boolean };
    }
  >;
  attempts: Map<string, DatasetPendingAttempt>;
  files: Map<string, { file: AppBackendFile; bytes: Uint8Array; uploader: string }>;
};

type PreviewSession = {
  datasets: Map<string, Promise<PreviewDatasetState>>;
  ready: Map<string, PreviewDatasetState>;
  listeners: Set<() => void>;
};

const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function jsonContainsString(value: unknown, needle: string): boolean {
  if (typeof value === "string") return value === needle;
  if (Array.isArray(value)) return value.some((item) => jsonContainsString(item, needle));
  if (value && typeof value === "object") {
    return Object.values(value).some((item) => jsonContainsString(item, needle));
  }
  return false;
}

/**
 * Isolated in-memory Visitor Preview for synced personal homes.
 *
 * Seeds each Collection from the owner's verified local replica snapshot when ready and runs
 * every visitor request (`invoke`, `query`, `attempt`, `upload`, `file`, change events) locally
 * as a link caller. Never sends preview mutations, uploads, or reads to the sync relay.
 */
export function createSyncedVisitorPreview(options: {
  ownerCopy?(): SyncedVisitorPreviewSource | null;
  runtime?: AppBackendRuntimeOptions;
  compile?(source: string, path: string, signal: AbortSignal): Promise<string>;
  assertCurrent(): void;
  lifetime: AbortSignal;
}) {
  const sessions = new Map<string, PreviewSession>();
  const nextRequestId = orderedRequestIds();
  const clearAll = () => {
    for (const session of sessions.values()) {
      session.listeners.clear();
      session.ready.clear();
      session.datasets.clear();
    }
    sessions.clear();
  };
  options.lifetime.addEventListener("abort", clearAll, { once: true });

  const sessionKeyFor = (
    publicationId: string,
    authorityRevision: number,
    visitor: AppPreviewVisitor,
  ) => `${visitor.sessionId ?? publicationId}:${publicationId}:${authorityRevision}`;

  const getSession = (key: string): PreviewSession => {
    let session = sessions.get(key);
    if (!session) {
      if (sessions.size >= MAX_PREVIEW_SESSIONS) {
        const oldest = sessions.keys().next().value;
        if (oldest !== undefined) sessions.delete(oldest);
      }
      session = { datasets: new Map(), ready: new Map(), listeners: new Set() };
      sessions.set(key, session);
    }
    return session;
  };

  const datasetState = async (
    session: PreviewSession,
    cap: AppDatasetCapability,
    signal: AbortSignal,
  ): Promise<PreviewDatasetState> => {
    let pending = session.datasets.get(cap.datasetId);
    if (!pending) {
      pending = (async () => {
        const copy = options.ownerCopy?.();
        const seed = await copy?.previewSeed?.({
          datasetId: cap.datasetId,
          revision: cap.revision,
          revisionSha256: cap.revisionSha256,
          signal,
        });
        if (!seed) throw new LocalAppUnavailableError(PREVIEW_UNAVAILABLE);
        if (!options.compile) throw new LocalAppUnavailableError(PREVIEW_UNAVAILABLE);
        const compiledSource = await options.compile(
          seed.operationSource,
          seed.revision.definition.operationsPath,
          signal,
        );
        const state: PreviewDatasetState = {
          datasetId: cap.datasetId,
          revision: seed.revision,
          compiledSource,
          currentDb: new Uint8Array(seed.snapshotBytes),
          dbRevision: 1,
          chain: Promise.resolve(),
          receipts: new Map(),
          attempts: new Map(),
          files: new Map(),
        };
        session.ready.set(cap.datasetId, state);
        return state;
      })();
      session.datasets.set(cap.datasetId, pending);
      void pending.catch(() => {
        if (session.datasets.get(cap.datasetId) === pending) session.datasets.delete(cap.datasetId);
      });
    }
    return pending;
  };

  const linkCaller = (visitor: AppPreviewVisitor) => ({
    kind: "link" as const,
    principalId: "preview",
    grantId: "preview",
    ...(visitor.user?.appUserId ? { appUserId: visitor.user.appUserId } : {}),
  });

  const enqueue = <T>(state: PreviewDatasetState, work: () => Promise<T>): Promise<T> => {
    const run = state.chain.then(work, work);
    state.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const evaluate = async (
    session: PreviewSession,
    state: PreviewDatasetState,
    defined: DatasetRevision["definition"]["operations"][number],
    input: JsonValue,
    visitor: AppPreviewVisitor,
    signal: AbortSignal,
    files: AppBackendFile[] = [],
  ) => {
    const evaluated = await evaluateAppOperation(
      {
        source: state.compiledSource,
        operation: defined.name,
        caller: linkCaller(visitor),
        input,
        nowMs: Date.now(),
        requestId: nextRequestId(),
        database: state.currentDb,
        tables: state.revision.definition.tables.map((table) => table.sqlName),
        readOnly: defined.readOnly,
        files,
        signal,
      },
      options.runtime,
    );
    const undoRefusal = defined.reversedBy !== undefined && missingUndo(defined, evaluated.result);
    if (undoRefusal) throw new AppBackendRuntimeError(undoRefusal);
    if (!defined.readOnly && evaluated.changed) {
      state.currentDb = evaluated.database;
      state.dbRevision += 1;
      for (const wake of [...session.listeners]) wake();
    }
    return evaluated.result;
  };

  const requireLinkOperation = (
    state: PreviewDatasetState,
    cap: AppDatasetCapability,
    name: string,
    readOnlyRequired: boolean,
  ) => {
    const capOp = cap.operations.find(
      (candidate) => candidate.name === name && (!readOnlyRequired || candidate.readOnly),
    );
    if (!capOp) throw new Error("This action is not approved for the app.");
    const defined = state.revision.definition.operations.find(
      (candidate) => candidate.operationId === capOp.operationId,
    );
    if (
      !defined ||
      defined.access !== "link" ||
      defined.profile === "bulk" ||
      (readOnlyRequired && !defined.readOnly)
    )
      throw new AppBackendRuntimeError({
        code: "operation_not_approved",
        message: "This action is not approved for the app.",
      });
    return defined;
  };

  const combinedSignal = (signal?: AbortSignal) =>
    signal ? AbortSignal.any([options.lifetime, signal]) : options.lifetime;

  return {
    async request(
      publicationId: string,
      capabilities: readonly AppDatasetCapability[],
      action: LocalAppAction,
      raw: unknown,
      visitor: AppPreviewVisitor,
      signal?: AbortSignal,
    ): Promise<unknown> {
      options.assertCurrent();
      const activeSignal = combinedSignal(signal);
      activeSignal.throwIfAborted();
      if (action === "list" || action === "create")
        throw new Error("This app is not approved for document Collection access.");
      if (action === "attempt") {
        if (!raw || typeof raw !== "object" || Array.isArray(raw))
          throw new Error("Invalid pending submission request.");
        const {
          authorityRevision,
          operation: name,
          dataset,
          ...rest
        } = raw as Record<string, unknown>;
        const parsed = parseDatasetAttemptRequest(rest);
        const identity = parseAppBackendInvokeRequest({
          authorityRevision,
          operation: name,
          input: {},
          idempotencyKey: "attempt",
          ...(Object.hasOwn(raw, "dataset") ? { dataset } : {}),
        });
        const cap = selectDatasetCapability(capabilities, identity.dataset);
        const session = getSession(
          sessionKeyFor(publicationId, identity.authorityRevision, visitor),
        );
        const state = await datasetState(session, cap, activeSignal);
        const defined = requireLinkOperation(state, cap, identity.operation, false);
        if (defined.readOnly) throw new Error("This action is not approved for the app.");
        const key = `${visitor.user?.appUserId ?? ""}:${defined.operationId}`;
        const existing = state.attempts.get(key) ?? null;
        if (parsed.action === "get" || parsed.action === "resume") {
          if (parsed.action === "resume" && existing) {
            const receiptKey = `${visitor.user?.appUserId ?? ""}:${defined.operationId}:${existing.idempotencyKey}`;
            const payloadSha256 = sha256([defined.operationId, existing.input, cap.revisionSha256]);
            const receipt = state.receipts.get(receiptKey);
            if (receipt && receipt.payloadSha256 === payloadSha256) {
              return {
                attempt: null,
                committedToken: existing.token,
              } satisfies DatasetAttemptResult;
            }
          }
          return { attempt: existing } satisfies DatasetAttemptResult;
        }
        if (parsed.action === "save") {
          if (existing) return { attempt: existing } satisfies DatasetAttemptResult;
          const attempt: DatasetPendingAttempt = {
            token: randomBytes(32).toString("base64url"),
            idempotencyKey: parsed.idempotencyKey,
            input: parsed.input,
          };
          state.attempts.set(key, attempt);
          return { attempt } satisfies DatasetAttemptResult;
        }
        if (existing && existing.token !== parsed.token) {
          throw new Error("Another submission is waiting. Reload it before continuing.");
        }
        state.attempts.delete(key);
        return { attempt: null } satisfies DatasetAttemptResult;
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
        if (!appBackendFileSignatureMatches(upload.contentType, bytes))
          throw new Error("The file's contents do not match its file type.");
        const cap = selectDatasetCapability(capabilities, upload.dataset);
        const session = getSession(sessionKeyFor(publicationId, authorityRevision, visitor));
        const state = await datasetState(session, cap, activeSignal);
        const hasLinkWrite = cap.operations.some((op) => {
          const def = state.revision.definition.operations.find(
            (candidate) => candidate.operationId === op.operationId,
          );
          return !!def && !def.readOnly && def.access === "link";
        });
        if (!hasLinkWrite) throw new Error("This app cannot upload files.");
        if (state.files.size >= MAX_PREVIEW_FILES_PER_DATASET)
          throw new Error("Visitor preview file limit reached.");
        const fileId = `prev_${randomBytes(16).toString("base64url")}`;
        const file: AppBackendFile = {
          fileId,
          name: upload.name,
          contentType: upload.contentType,
          byteLength: bytes.byteLength,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        };
        state.files.set(fileId, {
          file,
          bytes: new Uint8Array(bytes),
          uploader: visitor.user?.appUserId ?? "",
        });
        return { file };
      }
      const { authorityRevision, ...input } = parseAppBackendInvokeRequest(raw);
      const cap = selectDatasetCapability(capabilities, input.dataset);
      const session = getSession(sessionKeyFor(publicationId, authorityRevision, visitor));
      const state = await datasetState(session, cap, activeSignal);
      const defined = requireLinkOperation(state, cap, input.operation, action === "query");
      return enqueue(state, async () => {
        activeSignal.throwIfAborted();
        options.assertCurrent();
        if (defined.readOnly) {
          const result = await evaluate(
            session,
            state,
            defined,
            input.input,
            visitor,
            activeSignal,
          );
          return { result, revision: state.dbRevision, replayed: false };
        }
        const receiptKey = `${visitor.user?.appUserId ?? ""}:${defined.operationId}:${input.idempotencyKey}`;
        const payloadSha256 = sha256([defined.operationId, input.input, cap.revisionSha256]);
        const prior = state.receipts.get(receiptKey);
        if (prior) {
          if (prior.payloadSha256 !== payloadSha256)
            throw new LocalAppConflictError(
              "This retry key was already used with a different request.",
            );
          return { ...prior.response, replayed: true };
        }
        const callerKey = visitor.user?.appUserId ?? "";
        const attached = [...state.files.values()]
          .filter((entry) => entry.uploader === callerKey)
          .map((entry) => entry.file);
        const result = await evaluate(
          session,
          state,
          defined,
          input.input,
          visitor,
          activeSignal,
          attached,
        );
        const response = { result, revision: state.dbRevision, replayed: false };
        state.receipts.set(receiptKey, { payloadSha256, response });
        return response;
      });
    },

    async readBrowserFile(
      publicationId: string,
      capabilities: readonly AppDatasetCapability[],
      raw: {
        authorityRevision: number;
        fileId: string;
        operation: string;
        input: unknown;
        dataset?: string;
      },
      visitor: AppPreviewVisitor,
      signal?: AbortSignal,
    ): Promise<{ file: AppBackendFile; bytes: Uint8Array }> {
      options.assertCurrent();
      const activeSignal = combinedSignal(signal);
      activeSignal.throwIfAborted();
      const input = parseAppBackendInvokeRequest({
        authorityRevision: raw.authorityRevision,
        operation: raw.operation,
        input: raw.input,
        idempotencyKey: "file-read",
        ...(raw.dataset === undefined ? {} : { dataset: raw.dataset }),
      });
      if (typeof raw.fileId !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(raw.fileId))
        throw new Error("Choose an approved read action for this file.");
      const cap = selectDatasetCapability(capabilities, input.dataset);
      const session = getSession(sessionKeyFor(publicationId, input.authorityRevision, visitor));
      const state = await datasetState(session, cap, activeSignal);
      const defined = requireLinkOperation(state, cap, input.operation, true);
      const result = await enqueue(state, () =>
        evaluate(session, state, defined, input.input, visitor, activeSignal),
      );
      if (!jsonContainsString(result, raw.fileId))
        throw new Error("This file is not available in visitor preview.");
      const stored = state.files.get(raw.fileId);
      if (!stored) throw new Error("This file is not available in visitor preview.");
      return { file: stored.file, bytes: new Uint8Array(stored.bytes) };
    },

    datasetRevisions(
      publicationId: string,
      authorityRevision: number,
      capabilities: readonly AppDatasetCapability[],
      visitor: AppPreviewVisitor,
    ): Record<string, number> {
      const session = sessions.get(sessionKeyFor(publicationId, authorityRevision, visitor));
      return Object.fromEntries(
        capabilities.map((cap) => [
          cap.alias ?? "",
          session?.ready.get(cap.datasetId)?.dbRevision ?? 1,
        ]),
      );
    },

    subscribeDatasetChanges(
      publicationId: string,
      authorityRevision: number,
      _capabilities: readonly AppDatasetCapability[],
      visitor: AppPreviewVisitor,
      onWake: () => void,
    ): () => void {
      const session = getSession(sessionKeyFor(publicationId, authorityRevision, visitor));
      session.listeners.add(onWake);
      return () => {
        session.listeners.delete(onWake);
      };
    },

    release(sessionId: string): void {
      const prefix = `${sessionId}:`;
      for (const [key, session] of sessions) {
        if (!key.startsWith(prefix)) continue;
        session.listeners.clear();
        session.ready.clear();
        session.datasets.clear();
        sessions.delete(key);
      }
    },

    releasePublication(publicationId: string): void {
      const marker = `:${publicationId}:`;
      for (const [key, session] of sessions) {
        if (!key.includes(marker)) continue;
        session.listeners.clear();
        session.ready.clear();
        session.datasets.clear();
        sessions.delete(key);
      }
    },

    close: clearAll,
  };
}
