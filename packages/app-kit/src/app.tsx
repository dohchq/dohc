import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

export type BackendStatus = 400 | 404 | 409 | 413 | 429 | 503;

export interface BackendRefusal {
  readonly code: string;
  readonly message: string;
}

export interface InvokeReply<T = unknown> {
  readonly result: T;
  readonly revision: number;
  readonly replayed: boolean;
}

/** An outside service's answer to a call the app declared in app.publish.json. */
export interface ExternalReply<T = unknown> {
  readonly status: number;
  readonly data: T;
}

export interface UploadedFileMeta {
  readonly fileId: string;
  readonly name: string;
  readonly contentType: string;
  readonly byteLength: number;
  readonly sha256: string;
}

export interface UploadReply {
  readonly file: UploadedFileMeta;
  readonly replayed: boolean;
}

export interface AppNotice {
  readonly message: string;
  readonly detail?: string;
}

export interface OpenCollectionOptions {
  readonly table: string;
  readonly history?: boolean;
  /** A record to open for editing, by its ID as the app reads it. Not with `history`. */
  readonly record?: string | number;
}

export interface FileReply {
  readonly file: UploadedFileMeta;
  readonly bytes: ArrayBuffer;
  blob(): Blob;
}

export interface FileUploadInput {
  readonly name: string;
  readonly contentType: string;
  readonly bytes: ArrayBuffer | Uint8Array;
}

export type AttemptRequest =
  | { readonly action: "get" }
  | { readonly action: "resume" }
  | { readonly action: "save"; readonly idempotencyKey: string; readonly input: unknown }
  | { readonly action: "clear"; readonly token: string };

export interface RetainedAttempt {
  readonly token: string;
  readonly idempotencyKey: string;
  readonly input: unknown;
}

export type AttemptResult =
  | { readonly attempt: RetainedAttempt | null; readonly committedToken?: never }
  | { readonly attempt: null; readonly committedToken: string };

export interface PrintOptions {
  readonly height?: number;
}

export class AppBackendError extends Error {
  readonly status: BackendStatus;
  readonly refusal?: BackendRefusal;
  readonly retryAfterMs?: number;

  constructor(
    status: BackendStatus,
    refusal?: BackendRefusal,
    message?: string,
    retryAfterMs?: number,
  ) {
    super(
      message ??
        refusal?.message ??
        (status === 429
          ? "Rate limit reached (HTTP 429). Wait a moment and try again."
          : `Request failed (${status}).`),
    );
    this.name = "AppBackendError";
    this.status = status;
    this.refusal = refusal;
    this.retryAfterMs = retryAfterMs;
  }

  get uncertain(): boolean {
    return this.status === 429 || this.status === 503;
  }
}

export function isAppBackendError(error: unknown): error is AppBackendError {
  return error instanceof AppBackendError;
}

export interface DatasetChangeEvent {
  readonly dataset: string;
  readonly revision: number;
}

export interface AppClient {
  invoke<T = unknown>(
    operation: string,
    input?: unknown,
    idempotencyKey?: string,
    options?: { readonly readOnly?: boolean; readonly signal?: AbortSignal },
  ): Promise<InvokeReply<T>>;
  read<T = unknown>(
    operation: string,
    input?: unknown,
    options?: { readonly signal?: AbortSignal },
  ): Promise<T>;
  upload(file: File | FileUploadInput, idempotencyKey: string): Promise<UploadReply>;
  file(fileId: string, operation: string, input?: unknown): Promise<FileReply>;
  attempt(operation: string, request: AttemptRequest): Promise<AttemptResult>;
  external<T = unknown>(operation: string, input?: unknown): Promise<ExternalReply<T>>;
  copyText?(text: string): Promise<void>;
  print?(options?: PrintOptions): Promise<void>;
  notice?(notice: AppNotice): Promise<boolean>;
  openCollection(options: OpenCollectionOptions): Promise<boolean>;
  /**
   * The owner's finished work after `after`, enabled once they approve the app on Main (and
   * toggleable anytime in App access / Review). Passing an arrival's id marks it and everything
   * before it seen.
   */
  workSummary?(options: { after: number }): Promise<WorkSummary>;
  /** Opens the app's review card at its Work summary switch. Needs a click in the app. */
  openAccess?(): Promise<boolean>;
  /**
   * Sends the owner's agent `text` in their private chat with it, on a press in the app. Without
   * text it sends nothing: "ready" when an agent can take a message, or "setup" after opening
   * Agents in Settings. "busy" while a message is sending or within 10 s of the last one. Needs
   * `"agent": true` in app.publish.json, a click, Enter, or Space in the app, and the app open on
   * Main in a canvas widget.
   */
  askAgent?(input?: { text?: string }): Promise<AskAgentResult>;
  /** Opens a file from the app's own folder beside the app. Needs a click in the app. */
  openFile?(options: { path: string }): Promise<boolean>;
  /**
   * Who signed in to the apps on this share link: `{ user: null }` before anyone does. null where the
   * host has no app sign-in, because the owner and members run as their own account.
   */
  appUser?(): Promise<{ user: AppUser | null } | null>;
  /** Takes the visitor to the share page to sign in, then reopens the app. Needs a click in the app. */
  signIn?(): Promise<boolean>;
  /** Signs the visitor out on the share page, then reopens the app. Needs a click in the app. */
  signOut?(): Promise<boolean>;
  dataset(alias: string): AppClient;
  subscribe?(listener: (event: DatasetChangeEvent) => void): () => void;
  close(): void;
}

export type AskAgentResult = "ready" | "sent" | "setup" | "busy" | "unavailable";

/** A share-link visitor signed in to the link's apps. `appUserId` is `caller.id` in row rules. */
export interface AppUser {
  readonly appUserId: string;
  readonly email: string;
}

export interface WorkArrival {
  readonly id: number;
  readonly kind: "page" | "app";
  readonly by: "person" | "agent";
  /** The first arrival of this kind by this worker since the switch went on. */
  readonly first: boolean;
}
export type WorkSummary =
  | { readonly on: false }
  | { readonly on: true; readonly arrivals: readonly WorkArrival[] };

export interface AppClientOptions {
  readonly invokeTimeoutMs?: number;
  readonly transferTimeoutMs?: number;
  readonly maxInFlight?: number;
  readonly port?: MessagePort;
}

const VALID_STATUSES: readonly number[] = [400, 404, 409, 413, 429, 503];
const DEFAULT_INVOKE_TIMEOUT_MS = 30_000;
const DEFAULT_TRANSFER_TIMEOUT_MS = 90_000;
const DEFAULT_MAX_IN_FLIGHT = 3;
const DATASET_ALIAS_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;

function assertDatasetAlias(alias: string): string {
  if (
    typeof alias !== "string" ||
    !DATASET_ALIAS_PATTERN.test(alias) ||
    alias === "prototype" ||
    alias === "constructor"
  ) {
    throw new Error(`Invalid Collection alias "${String(alias)}".`);
  }
  return alias;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isFileMeta = (value: unknown): value is UploadedFileMeta =>
  isRecord(value) &&
  typeof value.fileId === "string" &&
  typeof value.name === "string" &&
  typeof value.contentType === "string" &&
  typeof value.byteLength === "number" &&
  typeof value.sha256 === "string";

const isAttemptResult = (
  value: unknown,
  action: AttemptRequest["action"],
): value is AttemptResult => {
  if (
    action === "resume" &&
    isRecord(value) &&
    Object.keys(value).sort().join() === "attempt,committedToken" &&
    value.attempt === null &&
    typeof value.committedToken === "string" &&
    /^[A-Za-z0-9_-]{43}$/.test(value.committedToken)
  )
    return true;
  if (!isRecord(value) || Object.keys(value).join() !== "attempt") return false;
  if (value.attempt === null) return true;
  const row = value.attempt;
  return (
    isRecord(row) &&
    Object.keys(row).sort().join() === "idempotencyKey,input,token" &&
    typeof row.token === "string" &&
    typeof row.idempotencyKey === "string" &&
    "input" in row
  );
};

function parseStatusError(
  status: BackendStatus,
  error: unknown,
): { refusal?: BackendRefusal; details?: { message?: string; retryAfterMs?: number } } {
  if (!isRecord(error)) return {};
  const keys = Object.keys(error).sort().join();
  const validCode = typeof error.code === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(error.code);
  const validMessage =
    typeof error.message === "string" &&
    error.message.length > 0 &&
    new TextEncoder().encode(error.message).byteLength <= 1024 &&
    !/[\u0000-\u001f\u007f]/.test(error.message);
  if (!validCode || !validMessage) return {};
  if (status === 409) {
    return keys === "code,message"
      ? { refusal: { code: error.code as string, message: error.message as string } }
      : {};
  }
  if (status === 413) {
    return keys === "code,message" ? { details: { message: error.message as string } } : {};
  }
  if (status === 429) {
    if (keys === "code,message") return { details: { message: error.message as string } };
    if (
      keys === "code,message,retryAfterMs" &&
      typeof error.retryAfterMs === "number" &&
      Number.isSafeInteger(error.retryAfterMs) &&
      error.retryAfterMs >= 0 &&
      error.retryAfterMs <= 3_600_000
    ) {
      return {
        details: { message: error.message as string, retryAfterMs: error.retryAfterMs },
      };
    }
  }
  return {};
}

const MAX_PRINT_HEIGHT = 50_000;

function measurePrintHeight(): number | undefined {
  if (typeof document === "undefined") return undefined;
  const raw = Math.max(
    document.documentElement?.scrollHeight ?? 0,
    document.body?.scrollHeight ?? 0,
  );
  if (!Number.isFinite(raw) || raw < 1) return undefined;
  return Math.min(MAX_PRINT_HEIGHT, Math.ceil(raw));
}

function abortError(): Error {
  return new DOMException("The request was aborted.", "AbortError");
}

function safeFileName(name: string, contentType: string): string {
  const cleaned = name
    .replace(/[\\/\u0000-\u001f\u007f]/g, "_")
    .trim()
    .slice(0, 120);
  if (cleaned && cleaned !== "." && cleaned !== "..") return cleaned;
  if (contentType === "application/pdf") return "file.pdf";
  if (contentType === "image/png") return "file.png";
  if (contentType === "image/jpeg") return "file.jpg";
  return "upload.bin";
}

// Apps bundle this module alone, so it repeats the host's Collection file limit, which the broker enforces.
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

async function normalizeUpload(
  file: File | FileUploadInput,
): Promise<{ name: string; contentType: string; bytes: ArrayBuffer }> {
  if (typeof File !== "undefined" && file instanceof File) {
    if (file.size < 1)
      throw new AppBackendError(400, undefined, "Attachment upload cannot be empty.");
    if (file.size > MAX_UPLOAD_BYTES) {
      throw new AppBackendError(
        413,
        undefined,
        `Attachment upload exceeded its limit of ${MAX_UPLOAD_BYTES} bytes. It used ${file.size} bytes.`,
      );
    }
    const contentType = file.type || "application/octet-stream";
    return {
      name: safeFileName(file.name, contentType),
      contentType,
      bytes: await file.arrayBuffer(),
    };
  }
  const input = file as FileUploadInput;
  const raw = input.bytes;
  if (!(raw instanceof Uint8Array) && !(raw instanceof ArrayBuffer))
    throw new AppBackendError(400, undefined, "Attachment upload cannot be empty.");
  if (raw.byteLength < 1)
    throw new AppBackendError(400, undefined, "Attachment upload cannot be empty.");
  if (raw.byteLength > MAX_UPLOAD_BYTES) {
    throw new AppBackendError(
      413,
      undefined,
      `Attachment upload exceeded its limit of ${MAX_UPLOAD_BYTES} bytes. It used ${raw.byteLength} bytes.`,
    );
  }
  const copy = raw instanceof Uint8Array ? raw.slice().buffer : raw.slice(0);
  return { name: input.name, contentType: input.contentType, bytes: copy };
}

export function mutationKey(kind: string): string {
  return `${kind}:${crypto.randomUUID()}`;
}

export interface AppBudget {
  readonly maxInFlight: number;
  readonly calls: { readonly burst: number; readonly refillMs: number };
  readonly files: { readonly burst: number; readonly refillMs: number };
}

const budgetRate = (value: unknown) =>
  isRecord(value) &&
  Number.isSafeInteger(value.burst) &&
  (value.burst as number) >= 1 &&
  Number.isSafeInteger(value.refillMs) &&
  (value.refillMs as number) >= 1
    ? { burst: value.burst as number, refillMs: value.refillMs as number }
    : null;

function parseBudget(value: unknown): AppBudget | null {
  if (!isRecord(value) || !Number.isSafeInteger(value.maxInFlight)) return null;
  const maxInFlight = value.maxInFlight as number,
    calls = budgetRate(value.calls),
    files = budgetRate(value.files);
  return maxInFlight >= 1 && calls && files ? { maxInFlight, calls, files } : null;
}

let resolveHostBudget: (budget: AppBudget | null) => void = () => {};
const hostBudget = new Promise<AppBudget | null>((resolve) => {
  resolveHostBudget = resolve;
});

/** The request budget dohc's host gives this app: resolves once the host connects, or null if it didn't say. */
export function appBudget(): Promise<AppBudget | null> {
  return hostBudget;
}

let capturedHostPort: MessagePort | null = null;
let capturedHostMaxInFlight: number | undefined;
const hostPortWaiters = new Set<(port: MessagePort, maxInFlight?: number) => void>();

function installHostChannelCapture() {
  if (typeof window === "undefined") return;
  const onMessage = (event: MessageEvent) => {
    if (capturedHostPort || event.source !== window.parent || event.source === window) return;
    if (
      !isRecord(event.data) ||
      event.data.kind !== "dohc-app-channel" ||
      event.data.version !== 1 ||
      event.ports.length !== 1
    ) {
      return;
    }
    capturedHostPort = event.ports[0]!;
    const hint = event.data.maxInFlight;
    capturedHostMaxInFlight =
      typeof hint === "number" && Number.isSafeInteger(hint) && hint >= 1 && hint <= 12
        ? hint
        : undefined;
    resolveHostBudget(parseBudget(event.data.budget));
    window.removeEventListener("message", onMessage);
    for (const waiter of hostPortWaiters) waiter(capturedHostPort, capturedHostMaxInFlight);
    hostPortWaiters.clear();
  };
  window.addEventListener("message", onMessage);
}

installHostChannelCapture();

type Pending = {
  message: Record<string, unknown>;
  transfer?: Transferable[];
  timeoutMs: number;
  counted: boolean;
  aborted: boolean;
  signal?: AbortSignal;
  onAbort?: () => void;
  check(value: unknown): boolean;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer?: ReturnType<typeof setTimeout>;
};

const latestRevisionLookup = new WeakMap<AppClient, () => number | null>();

interface OwnWrites {
  /** Every revision after `from` up to `to` is a write this client made. */
  explain(from: number, to: number): boolean;
  /** Resolves once the writes now out have ended, or null when none is. */
  settled(): Promise<unknown> | null;
}
const ownWritesLookup = new WeakMap<AppClient, OwnWrites>();

function createManagedClient(options: AppClientOptions, shared: boolean): AppClient {
  const invokeTimeoutMs = options.invokeTimeoutMs ?? DEFAULT_INVOKE_TIMEOUT_MS;
  // A transfer also gets its bytes at 128 KiB/s, the slowest rate the hosts allow; a read sizes for the largest file.
  const transferTimeoutMs = (byteLength: number) =>
    options.transferTimeoutMs ?? DEFAULT_TRANSFER_TIMEOUT_MS + Math.ceil(byteLength / 131.072);
  let maxInFlight = options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT;

  let port: MessagePort | undefined;
  let closed = false;
  let inFlight = 0,
    fileReadsInFlight = 0;
  const waiting: Pending[] = [];
  const waitingImmediate: Pending[] = [];
  const sent = new Map<string, Pending>();
  const latestRevisions = new Map<string, number>();
  const listeners = new Set<(event: DatasetChangeEvent) => void>();

  const recordDatasetChange = (dataset: string, revision: number) => {
    if (revision <= (latestRevisions.get(dataset) ?? -1)) return;
    latestRevisions.set(dataset, revision);
    for (const listener of [...listeners]) {
      try {
        listener({ dataset, revision });
      } catch {}
    }
  };

  const detachAbort = (item: Pending) => {
    if (item.signal && item.onAbort) {
      item.signal.removeEventListener("abort", item.onAbort);
      item.onAbort = undefined;
    }
  };

  const fail = (item: Pending, status: BackendStatus) => {
    clearTimeout(item.timer);
    detachAbort(item);
    if (!item.aborted) item.reject(new AppBackendError(status));
  };

  const fileRead = (item: Pending) => item.message.op === "backend.file";
  const settle = (item: Pending) => {
    if (item.counted) inFlight -= 1;
    if (fileRead(item)) fileReadsInFlight -= 1;
  };

  const dispatch = (item: Pending) => {
    const id = item.message.id as string;
    clearTimeout(item.timer);
    if (item.counted) inFlight += 1;
    if (fileRead(item)) fileReadsInFlight += 1;
    sent.set(id, item);
    item.timer = setTimeout(() => {
      if (sent.delete(id)) {
        settle(item);
        fail(item, 503);
        pump();
      }
    }, item.timeoutMs);
    try {
      if (item.transfer?.length) port!.postMessage(item.message, item.transfer);
      else port!.postMessage(item.message);
    } catch {
      sent.delete(id);
      settle(item);
      fail(item, 503);
    }
  };

  const pump = () => {
    while (port && !closed && waitingImmediate.length > 0) {
      dispatch(waitingImmediate.shift()!);
    }
    while (port && !closed && inFlight < maxInFlight && waiting.length > 0) {
      const call = waiting.findIndex((item) => !fileRead(item));
      const next = call >= 0 ? call : fileReadsInFlight < Math.max(1, maxInFlight - 1) ? 0 : -1;
      if (next < 0) return;
      dispatch(waiting.splice(next, 1)[0]!);
    }
  };

  const bindPort = (nextPort: MessagePort, hostMaxInFlight?: number) => {
    if (closed || port) return;
    if (options.maxInFlight === undefined && hostMaxInFlight !== undefined) {
      maxInFlight = hostMaxInFlight;
    }
    port = nextPort;
    port.onmessage = ({ data }: MessageEvent) => {
      if (!isRecord(data)) return;
      if (
        data.kind === "dataset.changed" &&
        typeof data.dataset === "string" &&
        typeof data.revision === "number" &&
        Number.isSafeInteger(data.revision) &&
        data.revision >= 0
      ) {
        recordDatasetChange(data.dataset, data.revision);
        return;
      }
      if (typeof data.id !== "string") return;
      const item = sent.get(data.id);
      if (!item) return;
      sent.delete(data.id);
      settle(item);
      clearTimeout(item.timer);
      detachAbort(item);
      if (!item.aborted) {
        if (data.ok === true && item.check(data.value)) {
          item.resolve(data.value);
        } else {
          const status: BackendStatus =
            data.ok !== true && VALID_STATUSES.includes(data.status as number)
              ? (data.status as BackendStatus)
              : 503;
          const parsed = parseStatusError(status, data.error);
          item.reject(
            new AppBackendError(
              status,
              parsed.refusal,
              parsed.details?.message,
              parsed.details?.retryAfterMs,
            ),
          );
        }
      }
      pump();
    };
    port.start();
    pump();
  };

  if (options.port) {
    bindPort(options.port);
  } else if (capturedHostPort) {
    bindPort(capturedHostPort, capturedHostMaxInFlight);
  } else {
    hostPortWaiters.add(bindPort);
  }

  const send = (
    message: Record<string, unknown>,
    timeoutMs: number,
    check: (value: unknown) => boolean,
    sendOptions?: {
      readonly immediate?: boolean;
      readonly signal?: AbortSignal;
      readonly transfer?: Transferable[];
    },
  ): Promise<unknown> =>
    new Promise((resolve, reject) => {
      if (closed) {
        reject(new AppBackendError(503));
        return;
      }
      const signal = sendOptions?.signal;
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      const queue = sendOptions?.immediate ? waitingImmediate : waiting;
      const item: Pending = {
        message: { id: crypto.randomUUID(), ...message },
        ...(sendOptions?.transfer?.length ? { transfer: sendOptions.transfer } : {}),
        timeoutMs,
        counted: !sendOptions?.immediate,
        aborted: false,
        signal,
        check,
        resolve,
        reject,
      };
      if (signal) {
        const onAbort = () => {
          if (item.aborted) return;
          item.aborted = true;
          detachAbort(item);
          const index = queue.indexOf(item);
          if (index >= 0) {
            queue.splice(index, 1);
            clearTimeout(item.timer);
          }
          reject(abortError());
        };
        item.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      item.timer = setTimeout(() => {
        const index = queue.indexOf(item);
        if (index >= 0) {
          queue.splice(index, 1);
          fail(item, 503);
        }
      }, timeoutMs);
      queue.push(item);
      pump();
    });

  const scopedViews = new Map<string, AppClient>();
  const closeRoot = () => {
    if (shared || closed) return;
    closed = true;
    hostPortWaiters.delete(bindPort);
    port?.close();
    for (const item of [...sent.values(), ...waitingImmediate, ...waiting]) {
      fail(item, 503);
    }
    sent.clear();
    waitingImmediate.length = 0;
    waiting.length = 0;
    listeners.clear();
  };
  const pressHost = (op: string): Promise<boolean> =>
    send({ op }, invokeTimeoutMs, (value) => typeof value === "boolean", { immediate: true }).then(
      (value) => value === true,
      () => false,
    );
  // This client's own writes, by the name each was sent under.
  const writes = new Map<
    string | undefined,
    { readonly revisions: Set<number>; readonly out: Set<Promise<void>> }
  >();
  const viewFor = (datasetAlias?: string): AppClient => {
    const scope = datasetAlias === undefined ? {} : { dataset: datasetAlias };
    const mine = { revisions: new Set<number>(), out: new Set<Promise<void>>() };
    writes.set(datasetAlias, mine);
    // A call may leave out the name only while the app has one Collection, so unnamed writes are that one's.
    const related = () =>
      [...writes].flatMap(([alias, sent]) =>
        alias === datasetAlias || alias === undefined || datasetAlias === undefined ? [sent] : [],
      );
    let answeredRevision = -1;
    const view: AppClient = {
      invoke<T = unknown>(
        operation: string,
        input: unknown = {},
        givenKey?: string,
        invokeOptions?: { readonly readOnly?: boolean; readonly signal?: AbortSignal },
      ): Promise<InvokeReply<T>> {
        const readOnly = invokeOptions?.readOnly === true ? { readOnly: true } : {};
        // A call that gives no key is a read. A write needs its own, to be retried safely.
        const isRead = invokeOptions?.readOnly === true || givenKey === undefined;
        const idempotencyKey = givenKey ?? `read:${crypto.randomUUID()}`;
        const known = Math.max(answeredRevision, latestRevisionLookup.get(view)?.() ?? -1);
        const reply = send(
          { op: "backend.invoke", ...scope, operation, idempotencyKey, input, ...readOnly },
          invokeTimeoutMs,
          (value) =>
            isRecord(value) &&
            "result" in value &&
            typeof value.revision === "number" &&
            typeof value.replayed === "boolean",
          invokeOptions?.signal ? { signal: invokeOptions.signal } : undefined,
        ) as Promise<InvokeReply<T>>;
        const write: Promise<void> = reply
          .then(
            ({ revision, replayed }) => {
              // A read that gave its own key answers with a revision that may be someone else's.
              if (!isRead && (replayed || revision > known)) mine.revisions.add(revision);
              answeredRevision = Math.max(answeredRevision, revision);
            },
            () => {},
          )
          .finally(() => mine.out.delete(write));
        if (!isRead) mine.out.add(write);
        // Its own promise, so a failure nobody handles is still reported.
        return reply.then((value) => value);
      },
      async read<T = unknown>(
        operation: string,
        input: unknown = {},
        readOptions?: { readonly signal?: AbortSignal },
      ): Promise<T> {
        const reply = await this.invoke<T>(operation, input, `read:${crypto.randomUUID()}`, {
          readOnly: true,
          ...(readOptions?.signal ? { signal: readOptions.signal } : {}),
        });
        return reply.result;
      },
      async upload(file: File | FileUploadInput, idempotencyKey: string): Promise<UploadReply> {
        const payload = await normalizeUpload(file);
        return send(
          {
            op: "backend.upload",
            ...scope,
            idempotencyKey,
            name: payload.name,
            contentType: payload.contentType,
            bytes: payload.bytes,
          },
          transferTimeoutMs(payload.bytes.byteLength),
          (value) =>
            isRecord(value) && isFileMeta(value.file) && typeof value.replayed === "boolean",
          { transfer: [payload.bytes] },
        ) as Promise<UploadReply>;
      },
      async file(fileId: string, operation: string, input: unknown = {}): Promise<FileReply> {
        const raw = (await send(
          { op: "backend.file", ...scope, fileId, operation, input },
          transferTimeoutMs(MAX_UPLOAD_BYTES),
          (value) =>
            isRecord(value) &&
            isFileMeta(value.file) &&
            value.bytes instanceof ArrayBuffer &&
            value.bytes.byteLength === value.file.byteLength,
        )) as { file: UploadedFileMeta; bytes: ArrayBuffer };
        return {
          file: raw.file,
          bytes: raw.bytes,
          blob() {
            return new Blob([raw.bytes], { type: raw.file.contentType });
          },
        };
      },
      attempt(operation: string, request: AttemptRequest): Promise<AttemptResult> {
        return send(
          { op: "backend.attempt", ...scope, operation, request },
          invokeTimeoutMs,
          (value) => isAttemptResult(value, request.action),
        ) as Promise<AttemptResult>;
      },
      external<T = unknown>(operation: string, input: unknown = {}): Promise<ExternalReply<T>> {
        return send(
          { op: "backend.external", operation, input },
          invokeTimeoutMs,
          (value) =>
            isRecord(value) &&
            Object.keys(value).sort().join() === "data,status" &&
            typeof value.status === "number",
        ) as Promise<ExternalReply<T>>;
      },
      async copyText(text: string): Promise<void> {
        if (typeof text !== "string") throw new AppBackendError(400);
        await send(
          { op: "host.copy", text },
          invokeTimeoutMs,
          (value) => isRecord(value) && value.copied === true,
          { immediate: true },
        );
      },
      async print(printOptions?: PrintOptions): Promise<void> {
        let height: number | undefined;
        if (printOptions?.height !== undefined) {
          if (
            typeof printOptions.height !== "number" ||
            !Number.isSafeInteger(printOptions.height) ||
            printOptions.height < 1 ||
            printOptions.height > MAX_PRINT_HEIGHT
          ) {
            throw new AppBackendError(400);
          }
          height = printOptions.height;
        } else {
          height = measurePrintHeight();
        }
        await send(
          { op: "host.print", ...(height !== undefined ? { height } : {}) },
          invokeTimeoutMs,
          (value) => isRecord(value) && value.printed === true,
          { immediate: true },
        );
      },
      async notice(notice: AppNotice): Promise<boolean> {
        const reply = await send(
          {
            op: "host.notice",
            message: notice.message,
            ...(notice.detail !== undefined ? { detail: notice.detail } : {}),
          },
          invokeTimeoutMs,
          (value) => isRecord(value) && typeof value.recorded === "boolean",
          { immediate: true },
        );
        return (reply as { recorded: boolean }).recorded;
      },
      async openCollection(options: OpenCollectionOptions): Promise<boolean> {
        const table = options?.table;
        if (
          typeof table !== "string" ||
          table.length !== 36 ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(table)
        )
          return false;
        const { history, record } = options;
        return send(
          { op: "host.openCollection", ...scope, table, history: history === true, record },
          invokeTimeoutMs,
          (value) => typeof value === "boolean",
          { immediate: true },
        ).then(
          (value) => value === true,
          () => false,
        );
      },
      async workSummary({ after }: { after: number }): Promise<WorkSummary> {
        if (!Number.isSafeInteger(after) || after < 0) throw new AppBackendError(400);
        return send(
          { op: "host.workSummary", after },
          invokeTimeoutMs,
          (value) =>
            isRecord(value) &&
            (value.on === false || (value.on === true && Array.isArray(value.arrivals))),
          { immediate: true },
        ) as Promise<WorkSummary>;
      },
      openAccess(): Promise<boolean> {
        return send(
          { op: "host.openAccess" },
          invokeTimeoutMs,
          (value) => typeof value === "boolean",
          {
            immediate: true,
          },
        ).then(
          (value) => value === true,
          () => false,
        );
      },
      askAgent(input?: { text?: string }): Promise<AskAgentResult> {
        const text = input?.text;
        return send(
          text === undefined ? { op: "host.askAgent" } : { op: "host.askAgent", text },
          invokeTimeoutMs,
          (value) => typeof value === "string",
          { immediate: true },
        ).then(
          (value) =>
            ["ready", "sent", "setup", "busy"].includes(value as string)
              ? (value as AskAgentResult)
              : "unavailable",
          (error: unknown) => {
            if (isAppBackendError(error) && (error.status === 400 || error.status === 413))
              throw error;
            return "unavailable";
          },
        );
      },
      openFile({ path }: { path: string }): Promise<boolean> {
        if (typeof path !== "string" || path === "") return Promise.resolve(false);
        return send({ op: "host.openFile", path }, invokeTimeoutMs, (v) => typeof v === "boolean", {
          immediate: true,
        }).then(
          (value) => value === true,
          () => false,
        );
      },
      appUser(): Promise<{ user: AppUser | null } | null> {
        return send(
          { op: "host.appUser" },
          invokeTimeoutMs,
          (value) => value === null || (isRecord(value) && "user" in value),
          { immediate: true },
        ).then(
          (value) => value as { user: AppUser | null } | null,
          () => null,
        );
      },
      signIn: () => pressHost("host.signIn"),
      signOut: () => pressHost("host.signOut"),
      dataset(alias: string): AppClient {
        const checked = assertDatasetAlias(alias);
        let scoped = scopedViews.get(checked);
        if (!scoped) scopedViews.set(checked, (scoped = viewFor(checked)));
        return scoped;
      },
      subscribe(listener: (event: DatasetChangeEvent) => void): () => void {
        if (closed) return () => {};
        const wrapped =
          datasetAlias === undefined
            ? listener
            : (event: DatasetChangeEvent) => {
                if (event.dataset === datasetAlias) listener(event);
              };
        listeners.add(wrapped);
        return () => listeners.delete(wrapped);
      },
      close() {
        if (datasetAlias !== undefined) return;
        closeRoot();
      },
    };
    ownWritesLookup.set(view, {
      explain(from, to) {
        const own = related();
        for (let revision = from + 1; revision <= to; revision += 1)
          if (!own.some(({ revisions }) => revisions.has(revision))) return false;
        return true;
      },
      settled() {
        const out = related().flatMap((sent) => [...sent.out]);
        return out.length > 0 ? Promise.all(out) : null;
      },
    });
    latestRevisionLookup.set(view, () =>
      datasetAlias !== undefined
        ? (latestRevisions.get(datasetAlias) ?? null)
        : latestRevisions.size > 0
          ? Math.max(...latestRevisions.values())
          : null,
    );
    return view;
  };
  return viewFor();
}

let sharedHostClient: AppClient | null = null;
let sharedPageHideWired = false;

function getSharedAppClient(options: AppClientOptions = {}): AppClient {
  if (!sharedHostClient) {
    sharedHostClient = createManagedClient(options, true);
    if (!sharedPageHideWired && typeof window !== "undefined") {
      sharedPageHideWired = true;
      const onPageHide = (event: PageTransitionEvent) => {
        if (event.persisted) return;
        window.removeEventListener("pagehide", onPageHide);
        const closing = sharedHostClient;
        sharedHostClient = null;
        sharedPageHideWired = false;
        if (closing && capturedHostPort) {
          capturedHostPort.close();
        }
      };
      window.addEventListener("pagehide", onPageHide);
    }
  }
  return sharedHostClient;
}

export function createAppClient(options: AppClientOptions = {}): AppClient {
  if (options.port) return createManagedClient(options, false);
  return getSharedAppClient(options);
}

export function copyText(text: string): Promise<void> {
  return getSharedAppClient().copyText!(text);
}

export function print(options?: PrintOptions): Promise<void> {
  return getSharedAppClient().print!(options);
}

export function notice(notice: AppNotice): Promise<boolean> {
  return getSharedAppClient().notice!(notice);
}

export function openCollection(options: OpenCollectionOptions): Promise<boolean> {
  return getSharedAppClient().openCollection(options);
}

const AppClientContext = createContext<AppClient | null>(null);

export interface AppProviderProps {
  readonly client?: AppClient;
  readonly children: ReactNode;
}

export function AppProvider({ client, children }: AppProviderProps) {
  const active = client ?? getSharedAppClient();
  return <AppClientContext.Provider value={active}>{children}</AppClientContext.Provider>;
}

export function useApp(): AppClient {
  const client = useContext(AppClientContext);
  if (!client) {
    throw new Error("Wrap your app in <AppProvider> before calling dohc/app hooks.");
  }
  return client;
}

export interface AppUserState {
  /** undefined while loading. null when signed out, or where the host has no app sign-in. */
  readonly user: AppUser | null | undefined;
  /** True in a share link's app, where a visitor can sign in to the link's apps. */
  readonly canSignIn: boolean;
  signIn(): Promise<boolean>;
  signOut(): Promise<boolean>;
}

/** The share-link visitor signed in to this app. Signing in or out reopens the app. */
export function useAppUser(): AppUserState {
  const client = useApp();
  const [answer, setAnswer] = useState<{ user: AppUser | null } | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    void (client.appUser?.() ?? Promise.resolve(null)).then((value) => {
      if (live) setAnswer(value);
    });
    return () => {
      live = false;
    };
  }, [client]);
  return useMemo(
    () => ({
      user: answer === undefined ? undefined : (answer?.user ?? null),
      canSignIn: !!answer,
      signIn: () => client.signIn?.() ?? Promise.resolve(false),
      signOut: () => client.signOut?.() ?? Promise.resolve(false),
    }),
    [answer, client],
  );
}

/**
 * What the app's operations take and answer, by Collection alias, or `""` for the only one. dohc-dev fills it in
 * from the Collections each time it builds the app. While it is empty, the hooks take any operation.
 */
export interface DatasetOperations {}

type OperationNames<Alias> = Alias extends keyof DatasetOperations
  ? keyof DatasetOperations[Alias] & string
  : [keyof DatasetOperations] extends [never]
    ? string
    : "Add { dataset: alias } to choose one of the app's Collections";
type ReadNames<Alias> = Alias extends keyof DatasetOperations
  ? {
      [Name in keyof DatasetOperations[Alias]]: DatasetOperations[Alias][Name] extends {
        readonly readOnly: true;
      }
        ? Name
        : never;
    }[keyof DatasetOperations[Alias]] &
      string
  : OperationNames<Alias>;

/** What one operation takes. */
export type DatasetInput<Name extends OperationNames<Alias>, Alias extends string = ""> = Side<
  Name,
  Alias,
  "input"
>;
/** What one operation answers, such as `DatasetOutput<"listTasks">["rows"][number]` for a row. */
export type DatasetOutput<Name extends OperationNames<Alias>, Alias extends string = ""> = Side<
  Name,
  Alias,
  "output"
>;

type Side<Name, Alias, Key extends string> = Alias extends keyof DatasetOperations
  ? Name extends keyof DatasetOperations[Alias]
    ? DatasetOperations[Alias][Name] extends Record<Key, infer Type>
      ? Type
      : unknown
    : unknown
  : unknown;

// Whether a call takes any operation and gets the types it names itself. One that names them, such as
// `useDatasetQuery<Row[]>("list")`, leaves `Name` a plain `string`. An operation or alias that is only known
// when the app runs, such as a `string` or `list${string}`, can't be looked up either.
type Open<Name extends string, Alias extends string> = [keyof DatasetOperations] extends [never]
  ? true
  : {} extends Record<Name, 1>
    ? true
    : {} extends Record<Alias, 1>
      ? true
      : false;
type Operation<Name extends string, Alias extends string, Names> =
  Open<Name, Alias> extends true ? string : Name extends Names ? Name : Names;
type Known<Name extends string, Alias extends string, Key extends string, Own> =
  Open<Name, Alias> extends true
    ? Own
    : unknown extends Side<Name, Alias, Key>
      ? Own
      : Side<Name, Alias, Key>;
type AliasOf<Name extends string, Alias extends string> =
  {} extends Record<Name, 1> ? string : Alias;

/** An object with keys, not a list or text: `useDatasetPages` adds its cursor to the input. */
interface Keyed {
  readonly [Symbol.iterator]?: never;
}

export interface DatasetQueryOptions<Alias extends string = string> {
  readonly enabled?: boolean;
  readonly dataset?: Alias;
  readonly live?: boolean;
}

export interface DatasetMutationOptions<Alias extends string = string> {
  readonly dataset?: Alias;
}

export interface OutsideChanges {
  /** Goes up when a newer answer holds a change this app did not make itself. The first answer never counts. */
  readonly count: number;
  /** The answer shown may hold such a change, and the app is waiting for its own write to know. */
  readonly waiting: boolean;
  /** Names the query and its input. `count` starts at 0 again when they change. */
  readonly source?: string;
}

export interface DatasetQueryState<T> {
  readonly data: T | undefined;
  readonly revision: number | null;
  readonly loading: boolean;
  readonly error: AppBackendError | null;
  /** Pass it to a `DataTable`, or call `playEffect` on what differs when its `count` goes up. */
  readonly outsideChanges: OutsideChanges;
  reload(): void;
}

type ScopedQueryResult<T> = {
  readonly scope: string;
  readonly data: T | undefined;
  readonly revision: number | null;
  readonly loading: boolean;
  readonly error: AppBackendError | null;
};

let nextClientId = 1;
const clientIds = new WeakMap<AppClient, number>();
function clientIdOf(client: AppClient): number {
  let id = clientIds.get(client);
  if (id === undefined) {
    id = nextClientId++;
    clientIds.set(client, id);
  }
  return id;
}

function resolveTargetClient(client: AppClient, dataset: string | undefined): AppClient | null {
  if (dataset === undefined) return client;
  try {
    return client.dataset(dataset);
  } catch {
    return null;
  }
}

type DatasetRead = (
  target: AppClient,
  operation: string,
  input: unknown,
  signal: AbortSignal,
) => Promise<{
  readonly result: unknown;
  readonly revision: number;
  /** The newest revision any of its pages holds, when they never agreed on one. */
  readonly newest?: number;
}>;

const readOnce: DatasetRead = (target, operation, input, signal) =>
  target.invoke(operation, input, undefined, { readOnly: true, signal });

const MAX_TORN_PAGE_RESTARTS = 2;

function pauseFor(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    signal.addEventListener("abort", stop, { once: true });
  });
}

async function readPage(target: AppClient, operation: string, input: unknown, signal: AbortSignal) {
  for (;;) {
    if (signal.aborted) throw abortError();
    try {
      return await readOnce(target, operation, input, signal);
    } catch (error) {
      if (!isAppBackendError(error) || error.status !== 429) throw error;
      await pauseFor(error.retryAfterMs ?? 2_000, signal);
    }
  }
}

const badPage = (operation: string, nextCursor: "without" | "repeating") =>
  new AppBackendError(400, undefined, `"${operation}" returned a page ${nextCursor} nextCursor.`);

const readAllPages: DatasetRead = async (target, operation, input, signal) => {
  if (!isRecord(input)) throw new AppBackendError(400);
  restart: for (let restarts = 0; ; restarts++) {
    const pages: unknown[] = [];
    const seen = new Set<string>();
    let revision: number | undefined;
    let newest = 0;
    let cursor: unknown = null;
    do {
      const reply = await readPage(
        target,
        operation,
        pages.length === 0 ? input : { ...input, after: cursor },
        signal,
      );
      revision ??= reply.revision;
      newest = Math.max(newest, reply.revision);
      if (reply.revision !== revision && restarts < MAX_TORN_PAGE_RESTARTS) continue restart;
      const page = reply.result;
      if (!isRecord(page) || page.nextCursor === undefined) throw badPage(operation, "without");
      pages.push(page);
      cursor = page.nextCursor;
      const key = JSON.stringify(cursor);
      if (seen.has(key)) throw badPage(operation, "repeating");
      seen.add(key);
    } while (cursor !== null);
    return { result: pages, revision: revision!, newest };
  }
};

export function useDatasetQuery<
  T = unknown,
  Name extends string = string,
  Alias extends string = "",
>(
  operation: Operation<Name, Alias, ReadNames<Alias>>,
  input?: Known<Name, Alias, "input", unknown>,
  options?: DatasetQueryOptions<AliasOf<Name, Alias>>,
): DatasetQueryState<Known<Name, Alias, "output", T>> {
  return useDatasetRead(operation, input, options, readOnce);
}

export function useDatasetPages<
  Page = unknown,
  Name extends string = string,
  Alias extends string = "",
>(
  operation: Operation<Name, Alias, ReadNames<Alias>>,
  input?: Extract<Known<Name, Alias, "input", Readonly<Record<string, unknown>>>, object> & Keyed,
  options?: DatasetQueryOptions<AliasOf<Name, Alias>>,
): DatasetQueryState<readonly Known<Name, Alias, "output", Page>[]> {
  return useDatasetRead(operation, input, options, readAllPages);
}

function useDatasetRead<T>(
  operation: string,
  input: unknown,
  options: DatasetQueryOptions | undefined,
  read: DatasetRead,
): DatasetQueryState<T> {
  const client = useApp();
  const datasetAlias = options?.dataset;
  const target = useMemo(() => resolveTargetClient(client, datasetAlias), [client, datasetAlias]);
  const enabled = options?.enabled ?? true;
  const live = options?.live ?? true;
  // The same input value is encoded once, not on every render.
  const serializedInput = useMemo(() => {
    if (!enabled) return null;
    if (input === undefined) return "{}";
    try {
      const encoded = JSON.stringify(input);
      return encoded === undefined ? null : encoded;
    } catch {
      return null;
    }
  }, [enabled, input]);
  const invalidInput = enabled && serializedInput === null;
  const invalidRequest = enabled && (target === null || invalidInput);
  const scope = `${target ? clientIdOf(target) : "invalid"}:${datasetAlias ?? ""}:${operation}:${
    !enabled ? "disabled" : invalidInput ? "invalid" : `s:${serializedInput}`
  }`;

  const [state, setState] = useState<ScopedQueryResult<T>>(() => ({
    scope,
    data: undefined,
    revision: null,
    loading: enabled && !invalidRequest,
    error: invalidRequest ? new AppBackendError(400) : null,
  }));
  const [version, setVersion] = useState(0);
  const [outside, setOutside] = useState({ scope, count: 0, waiting: false });
  const hook = useId();
  // The revisions still to judge: after `from`, up to `newest`. `to` is the one shown, and `out`
  // ends with the app's own writes that were out when it arrived. A later write can't be in it.
  const unjudged = useRef<{
    from: number;
    to: number;
    newest: number;
    out: Promise<unknown> | null;
  } | null>(null);
  const generation = useRef(0);
  const liveRef = useRef(live);
  liveRef.current = live;
  const shownRef = useRef(state);
  shownRef.current = state;
  const pendingRef = useRef<{ scope: string; revision: number | null }>({ scope, revision: null });
  const syncLiveRef = useRef<(() => void) | null>(null);

  const reload = useCallback(() => {
    setVersion((current) => current + 1);
  }, []);

  useEffect(() => {
    syncLiveRef.current?.();
  }, [live]);

  useEffect(() => {
    if (shownRef.current.scope !== scope) {
      unjudged.current = null;
      setOutside({ scope, count: 0, waiting: false });
    }
    if (!enabled) {
      setState({ scope, data: undefined, revision: null, loading: false, error: null });
      return;
    }
    if (!target || serializedInput === null) {
      setState((current) =>
        current.scope === scope && current.error?.status === 400 && !current.loading
          ? current
          : {
              scope,
              data: undefined,
              revision: null,
              loading: false,
              error: new AppBackendError(400),
            },
      );
      return;
    }
    let alive = true,
      inFlight = false,
      currentRev = shownRef.current.scope === scope ? shownRef.current.revision : null,
      wantedRev = pendingRef.current.scope === scope ? pendingRef.current.revision : null,
      retryDelay = 250,
      retryTimer: ReturnType<typeof setTimeout> | undefined,
      activeController: AbortController | null = null;
    const clearRetry = () => {
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
    };
    const latestWanted = () =>
      Math.max(wantedRev ?? -1, latestRevisionLookup.get(target)?.() ?? -1);
    const parsedInput: unknown = JSON.parse(serializedInput);
    const judge = (settled = false) => {
      const seen = unjudged.current;
      if (!seen) return;
      const changed =
        seen.newest > seen.from && !ownWritesLookup.get(target)?.explain(seen.from, seen.newest);
      const out = changed && !settled ? seen.out : null;
      if (out)
        void out.then(() => {
          // A newer answer judges for itself.
          if (alive && unjudged.current === seen) judge(true);
        });
      else {
        // An answer from before the last one brings nothing new, and neither does the way back.
        const from = Math.max(seen.from, seen.to);
        unjudged.current = { from, to: from, newest: from, out: null };
      }
      const waiting = out !== null;
      const count = changed && !waiting ? 1 : 0;
      setOutside((current) =>
        current.scope === scope && count === 0 && current.waiting === waiting
          ? current
          : { scope, count: (current.scope === scope ? current.count : 0) + count, waiting },
      );
    };
    judge();
    const runFetch = (background: boolean) => {
      if (!alive) return;
      clearRetry();
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      const token = ++generation.current;
      inFlight = true;
      if (!background) {
        retryDelay = 250;
        setState((current) =>
          current.scope === scope
            ? { ...current, loading: true, error: null }
            : { scope, data: undefined, revision: null, loading: true, error: null },
        );
      }
      read(target, operation, parsedInput, controller.signal).then(
        (reply) => {
          if (!alive || token !== generation.current || controller.signal.aborted) return;
          inFlight = false;
          retryDelay = 250;
          currentRev = reply.revision;
          const newest = reply.newest ?? reply.revision;
          const last = unjudged.current;
          unjudged.current = {
            from: last?.from ?? reply.revision,
            to: reply.revision,
            // The first answer has nothing before it to differ from.
            newest: last ? Math.max(last.newest, newest) : reply.revision,
            // The same news again keeps the writes that were out when it first arrived.
            out:
              last && newest <= last.newest
                ? last.out
                : (ownWritesLookup.get(target)?.settled() ?? null),
          };
          // In the same render as the rows, so a table compares the right ones.
          judge();
          setState({
            scope,
            data: reply.result as T,
            revision: reply.revision,
            loading: false,
            error: null,
          });
          const wanted = latestWanted();
          if (wanted <= reply.revision) wantedRev = null;
          else if (liveRef.current) {
            wantedRev = wanted;
            runFetch(true);
          }
        },
        (caught: unknown) => {
          if (!alive || token !== generation.current || controller.signal.aborted) return;
          inFlight = false;
          const error = caught instanceof AppBackendError ? caught : new AppBackendError(503);
          setState((current) =>
            current.scope === scope
              ? { ...current, loading: false, error }
              : { scope, data: undefined, revision: null, loading: false, error },
          );
          if (
            error.uncertain &&
            liveRef.current &&
            wantedRev !== null &&
            (currentRev === null || wantedRev > currentRev)
          ) {
            const delay = Math.max(retryDelay, Math.min(10_000, error.retryAfterMs ?? 0));
            retryDelay = Math.min(4_000, retryDelay * 2);
            retryTimer = setTimeout(() => {
              retryTimer = undefined;
              if (alive && liveRef.current && !inFlight) runFetch(true);
            }, delay);
          } else if (!error.uncertain) {
            wantedRev = null;
          }
        },
      );
    };
    syncLiveRef.current = () => {
      if (!alive) return;
      if (!liveRef.current) {
        clearRetry();
        return;
      }
      const wanted = latestWanted();
      if (wanted >= 0 && (currentRev === null || wanted > currentRev) && !inFlight) {
        wantedRev = wanted;
        runFetch(true);
      }
    };
    const unsubscribe = target.subscribe?.((event) => {
      if (!alive) return;
      if (currentRev !== null && event.revision <= currentRev) return;
      wantedRev = Math.max(wantedRev ?? -1, event.revision);
      if (!liveRef.current || inFlight || retryTimer !== undefined) return;
      runFetch(true);
    });
    runFetch(false);
    return () => {
      alive = false;
      pendingRef.current = { scope, revision: wantedRev };
      activeController?.abort();
      activeController = null;
      syncLiveRef.current = null;
      clearRetry();
      unsubscribe?.();
    };
  }, [enabled, operation, read, scope, serializedInput, target, version]);

  const matched = state.scope === scope;
  const invalidRequestError = useMemo(
    () => (invalidRequest ? new AppBackendError(400) : null),
    [invalidRequest],
  );
  // An answer to an earlier question can still land after the page asked another one.
  const { count, waiting } = outside.scope === scope ? outside : { count: 0, waiting: false };
  const source = `${hook}:${scope}`;
  const outsideChanges = useMemo(() => ({ count, waiting, source }), [count, waiting, source]);
  // A render that changes nothing returns the same object, so a caller's memo or effect keyed on it stays put.
  return useMemo(
    () => ({
      data: matched ? state.data : undefined,
      revision: matched ? state.revision : null,
      loading: matched ? state.loading : enabled && !invalidRequest,
      error: matched ? state.error : invalidRequestError,
      outsideChanges,
      reload,
    }),
    [enabled, invalidRequest, invalidRequestError, matched, outsideChanges, reload, state],
  );
}

export interface DatasetMutationState<TInput, TResult> {
  mutate(input: TInput, idempotencyKey?: string): Promise<InvokeReply<TResult>>;
  retry(): Promise<InvokeReply<TResult> | null>;
  discardPending(): void;
  readonly pending: boolean;
  readonly uncertain: boolean;
  readonly error: AppBackendError | null;
}

type RetainedSubmission = {
  readonly id: number;
  readonly scopeKey: string;
  readonly client: AppClient;
  readonly operation: string;
  readonly key: string;
  readonly payloadJson: string;
};

export function useDatasetMutation<
  TInput = unknown,
  TResult = unknown,
  Name extends string = string,
  Alias extends string = "",
>(
  operation: Operation<Name, Alias, OperationNames<Alias>>,
  options?: DatasetMutationOptions<AliasOf<Name, Alias>>,
): DatasetMutationState<
  Known<Name, Alias, "input", TInput>,
  Known<Name, Alias, "output", TResult>
> {
  return useDatasetWrite(operation, options);
}

function useDatasetWrite<TInput, TResult>(
  operation: string,
  options: DatasetMutationOptions | undefined,
): DatasetMutationState<TInput, TResult> {
  const client = useApp();
  const datasetAlias = options?.dataset;
  const target = useMemo(() => resolveTargetClient(client, datasetAlias), [client, datasetAlias]);
  const scopeKey = `${clientIdOf(client)}:${datasetAlias ?? ""}`;
  const [inFlightByScope, setInFlightByScope] = useState<Record<string, number>>({});
  const [errorByScope, setErrorByScope] = useState<Record<string, AppBackendError | null>>({});
  const [retainedByScope, setRetainedByScope] = useState<
    Record<string, readonly RetainedSubmission[]>
  >({});
  const retainedByScopeRef = useRef<Record<string, readonly RetainedSubmission[]>>({});
  const nextAttemptId = useRef(1);
  const discardFloorByScope = useRef(new Map<string, number>());
  const inFlightRetries = useRef(new Map<number, Promise<InvokeReply<TResult>>>());
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const updateRetainedForScope = useCallback(
    (
      targetScope: string,
      updater: (current: readonly RetainedSubmission[]) => readonly RetainedSubmission[],
    ) => {
      const existing = retainedByScopeRef.current[targetScope] ?? [];
      const nextList = updater(existing);
      const nextMap = { ...retainedByScopeRef.current, [targetScope]: nextList };
      retainedByScopeRef.current = nextMap;
      if (mounted.current) {
        setRetainedByScope(nextMap);
      }
    },
    [],
  );

  const execute = useCallback(
    async (submission: RetainedSubmission): Promise<InvokeReply<TResult>> => {
      const targetScope = submission.scopeKey;
      let payload: unknown;
      try {
        payload = JSON.parse(submission.payloadJson);
      } catch {
        const badInput = new AppBackendError(400);
        const floor = discardFloorByScope.current.get(targetScope) ?? 0;
        if (mounted.current && submission.id >= floor) {
          setErrorByScope((current) => ({ ...current, [targetScope]: badInput }));
        }
        updateRetainedForScope(targetScope, (current) =>
          current.filter((item) => item.id !== submission.id),
        );
        throw badInput;
      }
      setInFlightByScope((current) => ({
        ...current,
        [targetScope]: (current[targetScope] ?? 0) + 1,
      }));
      setErrorByScope((current) => ({ ...current, [targetScope]: null }));
      try {
        const reply = await submission.client.invoke<TResult>(
          submission.operation,
          payload,
          submission.key,
        );
        updateRetainedForScope(targetScope, (current) =>
          current.filter((item) => item.id !== submission.id),
        );
        return reply;
      } catch (caught) {
        const backendError = caught instanceof AppBackendError ? caught : new AppBackendError(503);
        const floor = discardFloorByScope.current.get(targetScope) ?? 0;
        const eligible = submission.id >= floor;
        if (mounted.current && eligible) {
          setErrorByScope((current) => ({ ...current, [targetScope]: backendError }));
        }
        if (backendError.uncertain && eligible) {
          updateRetainedForScope(targetScope, (current) =>
            current.some((item) => item.id === submission.id) ? current : [...current, submission],
          );
        } else {
          updateRetainedForScope(targetScope, (current) =>
            current.filter((item) => item.id !== submission.id),
          );
        }
        throw backendError;
      } finally {
        if (mounted.current) {
          setInFlightByScope((current) => ({
            ...current,
            [targetScope]: Math.max(0, (current[targetScope] ?? 0) - 1),
          }));
        }
      }
    },
    [updateRetainedForScope],
  );

  const mutate = useCallback(
    async (input: TInput, idempotencyKey?: string) => {
      if (!target) {
        const badAlias = new AppBackendError(400);
        if (mounted.current) {
          setErrorByScope((current) => ({ ...current, [scopeKey]: badAlias }));
        }
        throw badAlias;
      }
      let payloadJson: string | undefined;
      try {
        payloadJson = input === undefined ? "{}" : JSON.stringify(input);
      } catch {
        payloadJson = undefined;
      }
      if (payloadJson === undefined) {
        const badInput = new AppBackendError(400);
        if (mounted.current) {
          setErrorByScope((current) => ({ ...current, [scopeKey]: badInput }));
        }
        throw badInput;
      }
      const submission: RetainedSubmission = {
        id: nextAttemptId.current++,
        scopeKey,
        client: target,
        operation,
        key: idempotencyKey ?? mutationKey(operation),
        payloadJson,
      };
      return execute(submission);
    },
    [execute, operation, scopeKey, target],
  );

  const retainedForScope = retainedByScope[scopeKey] ?? [];

  const retry = useCallback(async () => {
    const floor = discardFloorByScope.current.get(scopeKey) ?? 0;
    const next = (retainedByScopeRef.current[scopeKey] ?? []).find((item) => item.id >= floor);
    if (!next) return null;
    const active = inFlightRetries.current.get(next.id);
    if (active) return active;
    const promise = execute(next).finally(() => {
      if (inFlightRetries.current.get(next.id) === promise) {
        inFlightRetries.current.delete(next.id);
      }
    });
    inFlightRetries.current.set(next.id, promise);
    return promise;
  }, [execute, scopeKey]);

  const discardPending = useCallback(() => {
    discardFloorByScope.current.set(scopeKey, nextAttemptId.current);
    for (const item of retainedByScopeRef.current[scopeKey] ?? []) {
      inFlightRetries.current.delete(item.id);
    }
    updateRetainedForScope(scopeKey, () => []);
    setErrorByScope((current) => ({ ...current, [scopeKey]: null }));
  }, [scopeKey, updateRetainedForScope]);

  return {
    mutate,
    retry,
    discardPending,
    pending: (inFlightByScope[scopeKey] ?? 0) > 0,
    uncertain: retainedForScope.length > 0,
    error: errorByScope[scopeKey] ?? null,
  };
}
