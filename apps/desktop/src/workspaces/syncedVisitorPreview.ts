import { createHash, randomBytes } from "node:crypto";
import {
  AppBackendRuntimeError,
  evaluateAppOperation,
  type AppBackendRuntimeOptions,
  type JsonValue,
} from "@dohc/app-backend-runtime";
import { refusedDatasetResult } from "@dohc/app-backend-runtime/dataset-host";
import { orderedRequestIds } from "@dohc/app-backend-runtime/supervisor";
import {
  APP_BACKEND_OPERATION_FILES,
  AppBackendLimitError,
  appBackendFileSignatureMatches,
  appBackendLimit,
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
import { contractRefusal } from "@dohc/security-contract/dataset-contract";
import { dohcDatasetOperations } from "@dohc/security-contract/dataset-operations";
import {
  LocalAppConflictError,
  LocalAppUnavailableError,
  type AppPreviewVisitor,
  type LocalAppAction,
} from "./localAppLaunch";
import { runWithFieldNames } from "./appFieldNames";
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
    /** Whether the app names fields. */
    fieldNames?: true;
    signal: AbortSignal;
  }): Promise<SyncedVisitorPreviewSeed | null>;
}

const MAX_PREVIEW_SESSIONS = 16;
const MAX_PREVIEW_DATABASE_BYTES = 16 * 1024 * 1024;
const MAX_PREVIEW_FILES_PER_DATASET = APP_BACKEND_OPERATION_FILES;
const MAX_PREVIEW_FILE_BYTES_PER_DATASET = 16 * 1024 * 1024;
const PREVIEW_FILE_ID = /^prev_[A-Za-z0-9_-]{16,128}$/;
export const PREVIEW_UNAVAILABLE =
  "This preview needs this Collection's local copy to finish syncing. Try again in a moment. If the Collection's rules changed, prepare the app again.";

type PreviewStoredFile = {
  file: AppBackendFile;
  bytes: Uint8Array;
  uploader: string;
  attached: boolean;
};

type PreviewDatasetState = {
  datasetId: string;
  revision: DatasetRevision;
  /** The operations whose calls name fields: the ones dohc wrote, for an app that asks. */
  named: ReadonlySet<string>;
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
  files: Map<string, PreviewStoredFile>;
  uploadReceipts: Map<string, { payloadSha256: string; file: AppBackendFile }>;
  fileBytes: number;
};

type PreviewSession = {
  controller: AbortController;
  signal: AbortSignal;
  datasets: Map<string, Promise<PreviewDatasetState>>;
  ready: Map<string, PreviewDatasetState>;
  listeners: Set<() => void>;
};

const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function until<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function referencedPreviewFileIds(input: unknown): Set<string> {
  const ids = new Set<string>();
  const collect = (value: unknown): void => {
    if (typeof value === "string" && PREVIEW_FILE_ID.test(value)) ids.add(value);
    else if (Array.isArray(value)) value.forEach(collect);
    else if (value && typeof value === "object") Object.values(value).forEach(collect);
  };
  collect(input);
  return ids;
}

/**
 * Isolated per-session Visitor Preview for synced personal homes.
 *
 * Seeds each Collection strictly locally from the owner's verified local replica snapshot when
 * warm and runs every visitor request (`invoke`, `query`, `attempt`, `upload`, `file`, change
 * events) locally through the sandboxed app runtime as a link caller. Never sends preview
 * mutations, uploads, reads, or sync requests to the relay, and discards all preview state
 * when the preview ends.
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
  const disposeSession = (session: PreviewSession) => {
    if (!session.controller.signal.aborted) session.controller.abort();
    session.listeners.clear();
    session.ready.clear();
    session.datasets.clear();
  };
  const clearAll = () => {
    for (const session of sessions.values()) disposeSession(session);
    sessions.clear();
  };
  options.lifetime.addEventListener("abort", clearAll, { once: true });

  const sessionKeyFor = (
    publicationId: string,
    authorityRevision: number,
    visitor: AppPreviewVisitor,
  ) => `${visitor.sessionId ?? publicationId}:${publicationId}:${authorityRevision}`;

  const getSession = (key: string): PreviewSession => {
    const existing = sessions.get(key);
    if (existing) {
      // Refresh insertion order for true LRU eviction.
      sessions.delete(key);
      sessions.set(key, existing);
      return existing;
    }
    if (sessions.size >= MAX_PREVIEW_SESSIONS) {
      const oldestKey = sessions.keys().next().value;
      if (oldestKey !== undefined) {
        const evicted = sessions.get(oldestKey);
        sessions.delete(oldestKey);
        if (evicted) disposeSession(evicted);
      }
    }
    const controller = new AbortController();
    const session: PreviewSession = {
      controller,
      signal: AbortSignal.any([options.lifetime, controller.signal]),
      datasets: new Map(),
      ready: new Map(),
      listeners: new Set(),
    };
    sessions.set(key, session);
    return session;
  };

  const datasetState = async (
    session: PreviewSession,
    cap: AppDatasetCapability,
    callerSignal: AbortSignal,
  ): Promise<PreviewDatasetState> => {
    let pending = session.datasets.get(cap.datasetId);
    if (!pending) {
      pending = (async () => {
        const copy = options.ownerCopy?.();
        const seed = await copy?.previewSeed?.({
          datasetId: cap.datasetId,
          revision: cap.revision,
          revisionSha256: cap.revisionSha256,
          ...(cap.fieldNames ? { fieldNames: true } : {}),
          signal: session.signal,
        });
        if (!seed) throw new LocalAppUnavailableError(PREVIEW_UNAVAILABLE);
        if (seed.snapshotBytes.byteLength > MAX_PREVIEW_DATABASE_BYTES) {
          throw new AppBackendLimitError(
            appBackendLimit(
              "Collection database",
              MAX_PREVIEW_DATABASE_BYTES,
              seed.snapshotBytes.byteLength,
              "bytes",
            ),
          );
        }
        if (!options.compile) throw new LocalAppUnavailableError(PREVIEW_UNAVAILABLE);
        const compiledSource = await options.compile(
          seed.operationSource,
          seed.revision.definition.operationsPath,
          session.signal,
        );
        session.signal.throwIfAborted();
        const state: PreviewDatasetState = {
          datasetId: cap.datasetId,
          revision: seed.revision,
          named: cap.fieldNames
            ? dohcDatasetOperations({ ...seed, definition: seed.revision.definition })
            : new Set(),
          compiledSource,
          currentDb: new Uint8Array(seed.snapshotBytes),
          dbRevision: 1,
          chain: Promise.resolve(),
          receipts: new Map(),
          attempts: new Map(),
          files: new Map(),
          uploadReceipts: new Map(),
          fileBytes: 0,
        };
        if (!session.signal.aborted) session.ready.set(cap.datasetId, state);
        return state;
      })();
      session.datasets.set(cap.datasetId, pending);
      void pending.catch(() => {
        if (session.datasets.get(cap.datasetId) === pending) session.datasets.delete(cap.datasetId);
      });
    }
    return until(pending, callerSignal);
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
    cap: AppDatasetCapability,
    defined: DatasetRevision["definition"]["operations"][number],
    input: JsonValue,
    visitor: AppPreviewVisitor,
    signal: AbortSignal,
    files: AppBackendFile[] = [],
  ) => {
    const run = async (input: JsonValue) => ({
      result: await evaluateNow(session, state, defined, input, visitor, signal, files),
    });
    if (!state.named.has(defined.name)) return (await run(input)).result;
    return (
      await runWithFieldNames(
        {
          definition: state.revision.definition,
          binding: cap,
          operationId: defined.operationId,
          input,
          caller: linkCaller(visitor),
        },
        run,
      )
    ).result;
  };

  const evaluateNow = async (
    session: PreviewSession,
    state: PreviewDatasetState,
    defined: DatasetRevision["definition"]["operations"][number],
    input: JsonValue,
    visitor: AppPreviewVisitor,
    signal: AbortSignal,
    files: AppBackendFile[],
  ) => {
    const caller = linkCaller(visitor);
    const refusedInput = contractRefusal(defined, "input", input, caller.kind);
    if (refusedInput) throw new AppBackendRuntimeError(refusedInput);
    const evaluated = await evaluateAppOperation(
      {
        source: state.compiledSource,
        operation: defined.name,
        caller,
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
    const refusal = refusedDatasetResult(defined, evaluated.result, caller);
    if (refusal) throw new AppBackendRuntimeError(refusal);
    if (!defined.readOnly && evaluated.changed && !session.signal.aborted) {
      state.currentDb = evaluated.database;
      state.dbRevision += 1;
      for (const attachedId of evaluated.attachedFileIds) {
        const stored = state.files.get(attachedId);
        if (stored) stored.attached = true;
      }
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

  const combinedSignal = (session: PreviewSession, signal?: AbortSignal) =>
    signal ? AbortSignal.any([session.signal, signal]) : session.signal;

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
        const activeSignal = combinedSignal(session, signal);
        activeSignal.throwIfAborted();
        const state = await datasetState(session, cap, activeSignal);
        return enqueue(state, async () => {
          activeSignal.throwIfAborted();
          options.assertCurrent();
          const defined = requireLinkOperation(state, cap, identity.operation, false);
          if (defined.readOnly) throw new Error("This action is not approved for the app.");
          const key = `${visitor.user?.appUserId ?? ""}:${defined.operationId}`;
          const existing = state.attempts.get(key) ?? null;
          if (parsed.action === "get" || parsed.action === "resume") {
            if (parsed.action === "resume" && existing) {
              const receiptKey = `${visitor.user?.appUserId ?? ""}:${defined.operationId}:${existing.idempotencyKey}`;
              const payloadSha256 = sha256([
                defined.operationId,
                existing.input,
                cap.revisionSha256,
              ]);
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
        });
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
        const activeSignal = combinedSignal(session, signal);
        activeSignal.throwIfAborted();
        const state = await datasetState(session, cap, activeSignal);
        return enqueue(state, async () => {
          activeSignal.throwIfAborted();
          options.assertCurrent();
          const hasLinkWrite = cap.operations.some((op) => {
            const def = state.revision.definition.operations.find(
              (candidate) => candidate.operationId === op.operationId,
            );
            return !!def && !def.readOnly && def.access === "link";
          });
          if (!hasLinkWrite) throw new Error("This app cannot upload files.");
          const callerKey = visitor.user?.appUserId ?? "";
          const bytesSha256 = createHash("sha256").update(bytes).digest("hex");
          const uploadReceiptKey = `${callerKey}:${upload.idempotencyKey}`;
          const payloadSha256 = sha256([upload.name, upload.contentType, bytesSha256]);
          const priorUpload = state.uploadReceipts.get(uploadReceiptKey);
          if (priorUpload) {
            if (priorUpload.payloadSha256 !== payloadSha256)
              throw new LocalAppConflictError(
                "This retry key was already used with a different upload.",
              );
            return { file: priorUpload.file };
          }
          if (state.files.size >= MAX_PREVIEW_FILES_PER_DATASET) {
            throw new AppBackendLimitError(
              appBackendLimit(
                "Visitor preview files",
                MAX_PREVIEW_FILES_PER_DATASET,
                state.files.size + 1,
                "files",
              ),
            );
          }
          if (state.fileBytes + bytes.byteLength > MAX_PREVIEW_FILE_BYTES_PER_DATASET) {
            throw new AppBackendLimitError(
              appBackendLimit(
                "Visitor preview upload storage",
                MAX_PREVIEW_FILE_BYTES_PER_DATASET,
                state.fileBytes + bytes.byteLength,
                "bytes",
              ),
            );
          }
          const fileId = `prev_${randomBytes(16).toString("base64url")}`;
          const file: AppBackendFile = {
            fileId,
            name: upload.name,
            contentType: upload.contentType,
            byteLength: bytes.byteLength,
            sha256: bytesSha256,
          };
          state.files.set(fileId, {
            file,
            bytes: new Uint8Array(bytes),
            uploader: callerKey,
            attached: false,
          });
          state.fileBytes += bytes.byteLength;
          state.uploadReceipts.set(uploadReceiptKey, { payloadSha256, file });
          return { file };
        });
      }
      const { authorityRevision, ...input } = parseAppBackendInvokeRequest(raw);
      const cap = selectDatasetCapability(capabilities, input.dataset);
      const session = getSession(sessionKeyFor(publicationId, authorityRevision, visitor));
      const activeSignal = combinedSignal(session, signal);
      activeSignal.throwIfAborted();
      const state = await datasetState(session, cap, activeSignal);
      const defined = requireLinkOperation(state, cap, input.operation, action === "query");
      return enqueue(state, async () => {
        activeSignal.throwIfAborted();
        options.assertCurrent();
        if (defined.readOnly) {
          const result = await evaluate(
            session,
            state,
            cap,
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
        const referencedIds = referencedPreviewFileIds(input.input);
        const attached: AppBackendFile[] = [];
        for (const fileId of referencedIds) {
          const stored = state.files.get(fileId);
          // Link callers may only attach their own uploaded files, matching dataset-blobs.ts.
          if (stored && stored.uploader === callerKey) {
            attached.push(stored.file);
          }
        }
        if (attached.length > APP_BACKEND_OPERATION_FILES) {
          throw new AppBackendLimitError(
            appBackendLimit(
              "Action attachments",
              APP_BACKEND_OPERATION_FILES,
              attached.length,
              "files",
            ),
          );
        }
        const result = await evaluate(
          session,
          state,
          cap,
          defined,
          input.input,
          visitor,
          activeSignal,
          attached,
        );
        activeSignal.throwIfAborted();
        options.assertCurrent();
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
      const activeSignal = combinedSignal(session, signal);
      activeSignal.throwIfAborted();
      const state = await datasetState(session, cap, activeSignal);
      const defined = requireLinkOperation(state, cap, input.operation, true);
      const result = await enqueue(state, async () => {
        activeSignal.throwIfAborted();
        options.assertCurrent();
        return evaluate(session, state, cap, defined, input.input, visitor, activeSignal);
      });
      activeSignal.throwIfAborted();
      options.assertCurrent();
      const granted = result as Record<string, unknown> | null;
      if (
        !granted ||
        typeof granted !== "object" ||
        Array.isArray(granted) ||
        Object.keys(granted).length !== 1 ||
        granted.fileId !== raw.fileId
      )
        throw new Error("This action does not grant access to the file.");
      const stored = state.files.get(raw.fileId);
      if (!stored || !stored.attached)
        throw new Error("This file is not available in visitor preview.");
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
        sessions.delete(key);
        disposeSession(session);
      }
    },

    releasePublication(publicationId: string): void {
      const marker = `:${publicationId}:`;
      for (const [key, session] of sessions) {
        if (!key.includes(marker)) continue;
        sessions.delete(key);
        disposeSession(session);
      }
    },

    close: clearAll,
  };
}
