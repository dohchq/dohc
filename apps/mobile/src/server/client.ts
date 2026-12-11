import type { ServerProblemKind } from "@dohc/interface-words/account";

// Requests to the person's dohc server. Every request names the server's origin and carries the sign-in's Bearer
// token, never a cookie, because the server refuses account requests that carry one. A request belongs to one
// sign-in: when that sign-in ends, its signal aborts every request still in flight, and each answer that arrives
// later rejects as cancelled instead of reaching the screen.

/**
 * Why a request gave no usable answer:
 * - `signed-out`: the server answered 401, so this sign-in has ended;
 * - `not-found`: 404, which the server also answers for something this account doesn't own;
 * - `server-busy`: 429, or any 5xx: the server failed for now, and the same request may work later;
 * - `offline`: no answer, or none in time;
 * - `refused`: any other status, such as a 400 for a request the server won't take;
 * - `invalid`: an answer the phone could not read;
 * - `cancelled`: the sign-in or the request was superseded first.
 */
export type ServerProblem =
  | "signed-out"
  | "not-found"
  | "server-busy"
  | "offline"
  | "refused"
  | "invalid"
  | "cancelled";

export class ServerError extends Error {
  /** `code` is the error code a refusal's answer named, such as `conflict`. */
  constructor(
    readonly problem: ServerProblem,
    readonly status: number | null = null,
    readonly code: string | null = null,
  ) {
    super(status === null ? problem : `${problem} (${status})`);
    this.name = "ServerError";
  }
}

/**
 * The problem a screen shows for a rejection, or null when it shows none: a cancelled request belongs to a sign-in
 * that has ended, and a 401 signs the phone out, which the whole app shows. Anything that isn't a ServerError reads
 * as a refusal.
 */
export function shownProblem(error: unknown): ServerProblemKind | null {
  if (!(error instanceof ServerError)) return "refused";
  switch (error.problem) {
    case "cancelled":
    case "signed-out":
      return null;
    case "not-found":
      return "refused";
    default:
      return error.problem;
  }
}

export type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

/** What the client needs of fetch: the app passes expo/fetch, which honours `credentials` and `redirect`. */
export interface FetchInit {
  readonly method: Method;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly credentials: "omit";
  readonly redirect: "error";
  readonly signal: AbortSignal;
}
export type Fetch = (
  url: string,
  init: FetchInit,
) => Promise<{
  readonly status: number;
  readonly headers?: { get(name: string): string | null };
  readonly body?: ReadableStream<Uint8Array> | null;
  json(): Promise<unknown>;
  arrayBuffer?(): Promise<ArrayBuffer>;
}>;

export const REQUEST_TIMEOUT_MS = 15_000;
export const SLOW_REQUEST_TIMEOUT_MS = 25_000;
export const BODY_STALL_TIMEOUT_MS = 15_000;
export const BODY_TOTAL_TIMEOUT_MS = 180_000;
const BODY_FALLBACK_TIMEOUT_MS = 60_000;

function concatChunks(chunks: readonly Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Reads a streaming response body while resetting an idle stall timer on every
 * non-empty chunk, bounded by an absolute cap and optional byte limit.
 */
async function readStreamBody(
  body: ReadableStream<Uint8Array>,
  options: {
    readonly signal: AbortSignal;
    readonly abortRequest: () => void;
    readonly stallMs: number;
    readonly totalMs: number;
    readonly maxBytes?: number;
    readonly keepAnswer?: boolean;
    /** Takes each part as it arrives, so the answer is never held whole. */
    readonly onChunk?: (chunk: Uint8Array) => Promise<void>;
  },
): Promise<{
  readonly bytes: Uint8Array;
  readonly timedOut: boolean;
  readonly oversized: boolean;
}> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let timedOut = false;
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  const triggerTimeout = () => {
    timedOut = true;
    options.abortRequest();
    void reader.cancel().catch(() => undefined);
  };
  const resetStall = () => {
    if (stallTimer !== null) clearTimeout(stallTimer);
    stallTimer = setTimeout(triggerTimeout, options.stallMs);
  };
  const totalTimer = setTimeout(triggerTimeout, options.totalMs);
  resetStall();
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done)
        return {
          bytes: options.onChunk ? new Uint8Array(0) : concatChunks(chunks, total),
          timedOut: false,
          oversized: false,
        };
      if (next.value.byteLength > 0) {
        total += next.value.byteLength;
        if (options.maxBytes !== undefined && total > options.maxBytes) {
          void reader.cancel().catch(() => undefined);
          return { bytes: new Uint8Array(0), timedOut: false, oversized: true };
        }
        if (options.onChunk) await options.onChunk(next.value);
        else chunks.push(next.value);
        resetStall();
      }
    }
  } catch (error) {
    if (timedOut) return { bytes: new Uint8Array(0), timedOut: true, oversized: false };
    // A part that could not be taken, such as a full disk, ends the download too.
    options.abortRequest();
    void reader.cancel().catch(() => undefined);
    if (options.signal.aborted && !options.keepAnswer) throw new ServerError("cancelled");
    throw error;
  } finally {
    if (stallTimer !== null) clearTimeout(stallTimer);
    clearTimeout(totalTimer);
    reader.releaseLock();
  }
}

async function fetchTimed(
  fetch: Fetch,
  url: string,
  init: Omit<FetchInit, "credentials" | "redirect" | "signal">,
  signal: AbortSignal,
  timeoutMs: number,
  keepAnswer = false,
): Promise<{
  readonly response: Awaited<ReturnType<Fetch>>;
  readonly abort: () => void;
  readonly resetTimer: (ms: number) => void;
  readonly clearTimer: () => void;
  readonly timedOut: () => boolean;
  readonly done: () => void;
}> {
  if (signal.aborted) throw new ServerError("cancelled");
  const own = new AbortController();
  const abort = () => own.abort();
  if (!keepAnswer) signal.addEventListener("abort", abort);
  let timer: ReturnType<typeof setTimeout> | null = setTimeout(abort, timeoutMs);
  const clearTimer = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const resetTimer = (ms: number) => {
    clearTimer();
    timer = setTimeout(abort, ms);
  };
  const done = () => {
    clearTimer();
    signal.removeEventListener("abort", abort);
  };
  try {
    const response = await fetch(url, {
      ...init,
      credentials: "omit",
      redirect: "error",
      signal: own.signal,
    });
    return {
      response,
      abort,
      resetTimer,
      clearTimer,
      timedOut: () => own.signal.aborted && !signal.aborted,
      done,
    };
  } catch {
    done();
    throw new ServerError(signal.aborted ? "cancelled" : "offline");
  }
}

export type ConditionalResult<T> =
  | { readonly notModified: true; readonly etag: string | null }
  | { readonly notModified: false; readonly value: T; readonly etag: string | null };

/**
 * Sends one JSON request and reads its JSON answer, and rejects with `offline` when nothing answers within the
 * timeout. Once headers arrive, active streaming transfers get a per-chunk stall timeout so slow links complete
 * without stalling forever. Once `signal` aborts it rejects with `cancelled`, even when the answer has already
 * arrived, unless `keepAnswer` is set.
 */
export async function exchange(
  fetch: Fetch,
  url: string,
  request: {
    readonly method: Method;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: unknown;
    readonly signal: AbortSignal;
    readonly timeoutMs?: number;
    readonly keepAnswer?: boolean;
    readonly onHeaders?: () => void;
  },
): Promise<{ readonly status: number; readonly body: unknown; readonly etag: string | null }> {
  const { signal } = request;
  const headerTimeout = request.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const strictShort = request.timeoutMs !== undefined && request.timeoutMs < REQUEST_TIMEOUT_MS;
  const { response, abort, resetTimer, clearTimer, timedOut, done } = await fetchTimed(
    fetch,
    url,
    {
      method: request.method,
      headers: {
        accept: "application/json",
        ...(request.body === undefined ? {} : { "content-type": "application/json" }),
        ...request.headers,
      },
      ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
    },
    signal,
    headerTimeout,
    request.keepAnswer,
  );
  request.onHeaders?.();
  try {
    let body: unknown;
    if (response.status === 304 || response.status === 204) {
      void response.body?.cancel().catch(() => undefined);
    } else if (response.body && typeof response.body.getReader === "function") {
      clearTimer();
      const stallMs = strictShort ? headerTimeout : BODY_STALL_TIMEOUT_MS;
      const totalMs = strictShort ? headerTimeout : BODY_TOTAL_TIMEOUT_MS;
      try {
        const read = await readStreamBody(response.body, {
          signal,
          abortRequest: abort,
          stallMs,
          totalMs,
          keepAnswer: request.keepAnswer,
        });
        if (read.timedOut || timedOut()) throw new ServerError("offline");
        if (read.bytes.byteLength > 0) {
          try {
            body = JSON.parse(new TextDecoder().decode(read.bytes));
          } catch {
            body = undefined;
          }
        }
      } catch (error) {
        if (error instanceof ServerError) throw error;
        if (timedOut()) throw new ServerError("offline");
        body = undefined;
      }
    } else {
      if (!strictShort) resetTimer(Math.max(headerTimeout, BODY_FALLBACK_TIMEOUT_MS));
      try {
        body = await response.json();
      } catch {
        body = undefined;
        if (timedOut()) throw new ServerError("offline");
      }
    }
    if (signal.aborted && !request.keepAnswer) throw new ServerError("cancelled");
    return { status: response.status, body, etag: response.headers?.get("etag") ?? null };
  } finally {
    done();
  }
}

/** The problem for a status that isn't a success. */
export function statusProblem(
  status: number,
): Exclude<ServerProblem, "offline" | "invalid" | "cancelled"> {
  if (status === 401) return "signed-out";
  if (status === 404) return "not-found";
  if (status === 429 || status >= 500) return "server-busy";
  return "refused";
}

/** What one request adds to the sign-in's: its own signal, which aborts it alone, and a longer wait for a held answer. */
export interface SendOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  /** True for long-poll requests held on the server, so their wait never counts as slow-link latency. */
  readonly held?: boolean;
}

/** What the phone uses of React Native's WebSocket. */
export interface LiveSocket {
  binaryType: string;
  readonly protocol: string;
  readonly readyState: number;
  onopen: (() => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  send(data: ArrayBuffer): void;
  close(): void;
  addEventListener(type: "close", listener: () => void): void;
}
/** React Native's WebSocket takes headers as a third argument, which the DOM's type leaves out. */
export type OpenSocket = (
  url: string,
  protocols: readonly string[],
  options: { readonly headers: Readonly<Record<string, string>> },
) => LiveSocket;
const openNativeSocket: OpenSocket = (url, protocols, options) =>
  new (WebSocket as unknown as new (
    url: string,
    protocols: string[],
    options: { headers: Record<string, string> },
  ) => LiveSocket)(url, [...protocols], { headers: { ...options.headers } });

/** What sends a file from disk as a request's body, natively: expo-file-system's `File`. */
export interface UploadSource {
  upload(
    url: string,
    options: {
      readonly httpMethod: "POST";
      readonly headers: Record<string, string>;
      readonly signal: AbortSignal;
      readonly sessionType: "foreground";
    },
  ): Promise<{ readonly status: number; readonly body: string }>;
}

export interface ServerClient {
  readonly origin: string;
  /**
   * Opens a WebSocket to `path` on the server with the sign-in's token in its Authorization header, so the token stays
   * in this client. The socket closes when the sign-in ends.
   */
  liveSocket(path: string, protocols: readonly string[]): LiveSocket;
  /**
   * Sends a request with the sign-in's token, and resolves its answer as `read` validates it. `read` returns null
   * for an answer it can't use. A 401 ends the sign-in.
   */
  send<T>(
    method: Method,
    path: string,
    read: (body: unknown) => T | null,
    body?: unknown,
    options?: SendOptions,
  ): Promise<T>;
  /** Sends a conditional GET with optional `If-None-Match`, returning `notModified` on 304 or the parsed value and `etag`. */
  getConditional<T>(
    path: string,
    read: (body: unknown) => T | null,
    options?: SendOptions & { readonly ifNoneMatch?: string | null },
  ): Promise<ConditionalResult<T>>;
  /** Sends a file from disk as the body, never read into JS, with custom headers, and parses a JSON response. */
  uploadFile<T>(
    path: string,
    read: (body: unknown) => T | null,
    file: UploadSource,
    headers: Readonly<Record<string, string>>,
    options?: SendOptions,
  ): Promise<T>;
  /** Sends raw binary bytes with custom headers and parses a JSON response. */
  upload<T>(
    path: string,
    read: (body: unknown) => T | null,
    bytes: Uint8Array,
    headers: Readonly<Record<string, string>>,
    options?: SendOptions,
  ): Promise<T>;
  /**
   * Sends a request with the sign-in's Bearer token and returns raw response bytes, bounded by `maxBytes`. With
   * `onChunk`, each part goes there as it arrives and the answer is empty.
   */
  bytes(
    method: Method,
    path: string,
    body?: unknown,
    options?: SendOptions & {
      readonly maxBytes?: number;
      readonly onChunk?: (chunk: Uint8Array) => Promise<void>;
    },
  ): Promise<Uint8Array>;
  /** True when recent non-held requests observed high latency or network timeouts. */
  slowLink?(): boolean;
  /** Fires whenever `slowLink()` flips between normal and slow. */
  onLinkChange?(listener: () => void): () => void;
}

/** The error code a refusal's answer names, as the server's errors carry it: `{ ok: false, error, code }`. */
function refusalCode(body: unknown): string | null {
  if (typeof body !== "object" || body === null || !("code" in body)) return null;
  return typeof body.code === "string" && body.code.length <= 64 ? body.code : null;
}

async function withScopedSignals<T>(
  signals: readonly (AbortSignal | undefined)[],
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const ending = new AbortController();
  const end = () => ending.abort();
  for (const signal of signals) {
    if (signal?.aborted) end();
    signal?.addEventListener("abort", end);
  }
  try {
    return await run(ending.signal);
  } finally {
    for (const signal of signals) signal?.removeEventListener("abort", end);
  }
}

export function createServerClient(options: {
  readonly origin: string;
  readonly token: string;
  readonly fetch: Fetch;
  /** Aborts when the sign-in ends. */
  readonly signal: AbortSignal;
  /** Called on a 401 from this sign-in. */
  readonly onSignedOut?: () => void;
  readonly timeoutMs?: number;
  readonly openSocket?: OpenSocket;
}): ServerClient {
  let slow = false;
  let slowStreak = 0;
  let fastStreak = 0;
  const linkListeners = new Set<() => void>();
  const setSlow = (next: boolean) => {
    if (next === slow) return;
    slow = next;
    for (const listener of [...linkListeners]) listener();
  };
  const observe = (elapsedMs: number, offline: boolean, held?: boolean) => {
    if (held) return;
    if ((offline && elapsedMs >= 1500) || elapsedMs >= 2500) {
      slowStreak += 1;
      fastStreak = 0;
      setSlow(true);
      return;
    }
    if (offline) return;
    if (elapsedMs >= 1500) {
      slowStreak += 1;
      fastStreak = 0;
      if (slowStreak >= 2) setSlow(true);
      return;
    }
    slowStreak = 0;
    if (elapsedMs < 400) {
      fastStreak += 2;
      setSlow(false);
    } else if (elapsedMs < 1000) {
      fastStreak += 1;
      if (fastStreak >= 2) setSlow(false);
    }
  };
  const effectiveTimeout = (explicit?: number) =>
    explicit ?? options.timeoutMs ?? (slow ? SLOW_REQUEST_TIMEOUT_MS : REQUEST_TIMEOUT_MS);
  const runJson = <T>(
    method: Method,
    path: string,
    read: (body: unknown) => T | null,
    body?: unknown,
    request?: SendOptions & { readonly ifNoneMatch?: string | null },
  ): Promise<ConditionalResult<T>> =>
    withScopedSignals([options.signal, request?.signal], async (signal) => {
      const started = Date.now();
      let ttfbMs: number | null = null;
      let answer: { readonly status: number; readonly body: unknown; readonly etag: string | null };
      try {
        answer = await exchange(options.fetch, `${options.origin}${path}`, {
          method,
          body,
          signal,
          timeoutMs: effectiveTimeout(request?.timeoutMs),
          headers: {
            authorization: `Bearer ${options.token}`,
            ...(request?.ifNoneMatch ? { "if-none-match": request.ifNoneMatch } : {}),
          },
          onHeaders: () => {
            ttfbMs = Date.now() - started;
          },
        });
      } catch (error) {
        if (error instanceof ServerError && error.problem === "offline")
          observe(Date.now() - started, true, request?.held);
        throw error;
      }
      observe(ttfbMs ?? Date.now() - started, false, request?.held);
      if (answer.status === 304 && request?.ifNoneMatch)
        return { notModified: true, etag: answer.etag ?? request.ifNoneMatch };
      if (answer.status < 200 || answer.status > 299) {
        const problem = statusProblem(answer.status);
        if (problem === "signed-out") options.onSignedOut?.();
        throw new ServerError(problem, answer.status, refusalCode(answer.body));
      }
      const value = read(answer.body);
      if (value === null) throw new ServerError("invalid", answer.status);
      return { notModified: false, value, etag: answer.etag };
    });
  return {
    origin: options.origin,
    slowLink: () => slow,
    onLinkChange(listener) {
      linkListeners.add(listener);
      return () => void linkListeners.delete(listener);
    },
    liveSocket(path, protocols) {
      if (options.signal.aborted) throw new ServerError("cancelled");
      const socket = (options.openSocket ?? openNativeSocket)(
        `${options.origin.replace(/^http/, "ws")}${path}`,
        protocols,
        { headers: { authorization: `Bearer ${options.token}` } },
      );
      const abort = () => socket.close();
      options.signal.addEventListener("abort", abort, { once: true });
      socket.addEventListener("close", () => options.signal.removeEventListener("abort", abort));
      return socket;
    },
    send: (method, path, read, body, request) =>
      runJson(method, path, read, body, request).then(
        (res) => (res as { value: ReturnType<typeof read> & {} }).value,
      ),
    getConditional: (path, read, request) => runJson("GET", path, read, undefined, request),
    uploadFile(path, read, file, headers, request) {
      return withScopedSignals([options.signal, request?.signal], async (signal) => {
        const timer = new AbortController();
        const timeout = setTimeout(() => timer.abort(), effectiveTimeout(request?.timeoutMs));
        let answer: { readonly status: number; readonly body: string };
        try {
          answer = await file.upload(`${options.origin}${path}`, {
            httpMethod: "POST",
            headers: {
              accept: "application/json",
              ...headers,
              authorization: `Bearer ${options.token}`,
            },
            signal: AbortSignal.any([signal, timer.signal]),
            sessionType: "foreground",
          });
        } catch {
          throw new ServerError(signal.aborted ? "cancelled" : "offline");
        } finally {
          clearTimeout(timeout);
        }
        if (signal.aborted) throw new ServerError("cancelled");
        let body: unknown;
        try {
          body = JSON.parse(answer.body);
        } catch {}
        if (answer.status < 200 || answer.status > 299) {
          const problem = statusProblem(answer.status);
          if (problem === "signed-out") options.onSignedOut?.();
          throw new ServerError(problem, answer.status, refusalCode(body));
        }
        const value = read(body);
        if (value === null) throw new ServerError("invalid", answer.status);
        return value;
      });
    },
    upload(path, read, bytes, headers, request) {
      return withScopedSignals([options.signal, request?.signal], async (signal) => {
        const started = Date.now();
        const headerTimeout = effectiveTimeout(request?.timeoutMs ?? 60_000);
        const strictShort =
          request?.timeoutMs !== undefined && request.timeoutMs < REQUEST_TIMEOUT_MS;
        const { response, abort, resetTimer, clearTimer, timedOut, done } = await fetchTimed(
          options.fetch,
          `${options.origin}${path}`,
          {
            method: "POST",
            headers: {
              accept: "application/json",
              ...headers,
              authorization: `Bearer ${options.token}`,
            },
            body: new Uint8Array(bytes) as unknown as string,
          },
          signal,
          headerTimeout,
        ).catch((error) => {
          if (error instanceof ServerError && error.problem === "offline")
            observe(Date.now() - started, true, request?.held);
          throw error;
        });
        observe(Date.now() - started, false, request?.held);
        try {
          let body: unknown;
          if (response.body && typeof response.body.getReader === "function") {
            clearTimer();
            const stallMs = strictShort ? headerTimeout : BODY_STALL_TIMEOUT_MS;
            const totalMs = strictShort ? headerTimeout : BODY_TOTAL_TIMEOUT_MS;
            try {
              const streamRead = await readStreamBody(response.body, {
                signal,
                abortRequest: abort,
                stallMs,
                totalMs,
              });
              if (streamRead.timedOut || timedOut()) throw new ServerError("offline");
              if (streamRead.bytes.byteLength > 0) {
                try {
                  body = JSON.parse(new TextDecoder().decode(streamRead.bytes));
                } catch {
                  body = undefined;
                }
              }
            } catch (error) {
              if (error instanceof ServerError) throw error;
              if (timedOut()) throw new ServerError("offline");
              body = undefined;
            }
          } else {
            if (!strictShort) resetTimer(Math.max(headerTimeout, BODY_FALLBACK_TIMEOUT_MS));
            try {
              body = await response.json();
            } catch {
              body = undefined;
              if (timedOut()) throw new ServerError("offline");
            }
          }
          if (timedOut()) throw new ServerError("offline");
          if (signal.aborted) throw new ServerError("cancelled");
          if (response.status < 200 || response.status > 299) {
            const problem = statusProblem(response.status);
            if (problem === "signed-out") options.onSignedOut?.();
            throw new ServerError(problem, response.status, refusalCode(body));
          }
          const value = read(body);
          if (value === null) throw new ServerError("invalid", response.status);
          return value;
        } finally {
          done();
        }
      });
    },
    bytes(method, path, body, request) {
      return withScopedSignals([options.signal, request?.signal], async (signal) => {
        const started = Date.now();
        const headerTimeout = effectiveTimeout(request?.timeoutMs);
        const { response, abort, clearTimer, timedOut, done } = await fetchTimed(
          options.fetch,
          `${options.origin}${path}`,
          {
            method,
            headers: {
              ...(body === undefined ? {} : { "content-type": "application/json" }),
              authorization: `Bearer ${options.token}`,
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          },
          signal,
          headerTimeout,
        ).catch((error) => {
          if (error instanceof ServerError && error.problem === "offline")
            observe(Date.now() - started, true, request?.held);
          throw error;
        });
        observe(Date.now() - started, false, request?.held);
        try {
          if (response.status < 200 || response.status > 299) {
            const errBody = await response.json().catch(() => undefined);
            if (signal.aborted) throw new ServerError("cancelled");
            const problem = statusProblem(response.status);
            if (problem === "signed-out") options.onSignedOut?.();
            throw new ServerError(problem, response.status, refusalCode(errBody));
          }
          const limit = request?.maxBytes;
          const rawLen = response.headers?.get("content-length") ?? null;
          const len = rawLen !== null && rawLen !== "" ? Number(rawLen) : Number.NaN;
          if (limit !== undefined && Number.isFinite(len) && len > limit)
            throw new ServerError("refused", 413, "payload_too_large");
          // A bounded body of known length gets a minute and its bytes at 128 KiB/s, as the server allows an upload.
          const transferMs =
            limit !== undefined && Number.isFinite(len) ? 60_000 + Math.ceil(len / 131.072) : 0;
          if (response.body && typeof response.body.getReader === "function") {
            clearTimer();
            const read = await readStreamBody(response.body, {
              signal,
              abortRequest: abort,
              stallMs: Math.max(BODY_STALL_TIMEOUT_MS, request?.timeoutMs ?? 0),
              totalMs: Math.max(BODY_TOTAL_TIMEOUT_MS, request?.timeoutMs ?? 0, transferMs),
              maxBytes: limit,
              onChunk: request?.onChunk,
            }).catch((error) => {
              if (error instanceof ServerError) throw error;
              throw new ServerError(signal.aborted ? "cancelled" : "offline");
            });
            if (read.oversized) throw new ServerError("refused", 413, "payload_too_large");
            if (read.timedOut || timedOut()) throw new ServerError("offline");
            if (signal.aborted) throw new ServerError("cancelled");
            return read.bytes;
          }
          if (!response.arrayBuffer) throw new ServerError("invalid", response.status);
          const raw = await response.arrayBuffer().catch(() => {
            throw new ServerError(signal.aborted ? "cancelled" : "offline");
          });
          if (signal.aborted) throw new ServerError("cancelled");
          if (limit !== undefined && raw.byteLength > limit)
            throw new ServerError("refused", 413, "payload_too_large");
          if (!request?.onChunk) return new Uint8Array(raw);
          await request.onChunk(new Uint8Array(raw));
          return new Uint8Array(0);
        } finally {
          done();
        }
      });
    },
  };
}

/** Shares one upstream request per key across concurrent callers, aborting upstream only when every waiter aborts. */
export function createSharedFlights<T>(options: { readonly keepSettled?: boolean } = {}) {
  const flights = new Map<
    string,
    { controller: AbortController; promise: Promise<T>; waiters: number; settled: boolean }
  >();
  return {
    get(key: string, signal: AbortSignal, start: (signal: AbortSignal) => Promise<T>): Promise<T> {
      if (signal.aborted) return Promise.reject(new ServerError("cancelled"));
      let flight = flights.get(key);
      if (!flight) {
        const controller = new AbortController();
        const created = {
          controller,
          waiters: 0,
          settled: false,
          promise: start(controller.signal).then(
            (value) => {
              created.settled = true;
              if (!options.keepSettled && flights.get(key) === created) flights.delete(key);
              return value;
            },
            (error: unknown) => {
              created.settled = true;
              if (flights.get(key) === created) flights.delete(key);
              throw error;
            },
          ),
        };
        flight = created;
        flights.set(key, created);
      }
      const active = flight;
      active.waiters += 1;
      return new Promise<T>((resolve, reject) => {
        let done = false;
        const onAbort = () => {
          if (done) return;
          done = true;
          active.waiters -= 1;
          if (active.waiters <= 0 && !active.settled) {
            if (flights.get(key) === active) flights.delete(key);
            active.controller.abort();
            void active.promise.then(
              () => reject(new ServerError("cancelled")),
              () => reject(new ServerError("cancelled")),
            );
            return;
          }
          reject(new ServerError("cancelled"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        void active.promise.then(
          (value) => {
            signal.removeEventListener("abort", onAbort);
            if (done) return;
            done = true;
            active.waiters -= 1;
            if (signal.aborted) reject(new ServerError("cancelled"));
            else resolve(value);
          },
          (error: unknown) => {
            signal.removeEventListener("abort", onAbort);
            if (done) return;
            done = true;
            active.waiters -= 1;
            reject(signal.aborted ? new ServerError("cancelled") : error);
          },
        );
      });
    },
    drop(key?: string) {
      if (key !== undefined) {
        const held = flights.get(key);
        if (held) {
          flights.delete(key);
          if (!held.settled) held.controller.abort();
        }
        return;
      }
      for (const held of flights.values()) if (!held.settled) held.controller.abort();
      flights.clear();
    },
  };
}

/** Requests whose results replace each other: each takes the next number, and only the latest may land. */
export function requestGenerations(parent?: AbortSignal): {
  next(): number;
  nextAbortable(): { readonly id: number; readonly signal: AbortSignal };
  isLatest(request: number): boolean;
  abort(): void;
} {
  let latest = 0;
  let active: AbortController | null = null;
  let detachParent: (() => void) | null = null;

  function abortActive() {
    detachParent?.();
    detachParent = null;
    active?.abort();
    active = null;
  }

  return {
    next() {
      const id = ++latest;
      abortActive();
      return id;
    },
    nextAbortable() {
      const id = ++latest;
      abortActive();
      const controller = new AbortController();
      if (parent?.aborted) {
        latest += 1;
        controller.abort();
        return { id, signal: controller.signal };
      }
      active = controller;
      if (parent) {
        const onParentAbort = () => {
          if (active === controller) {
            latest += 1;
            abortActive();
          }
        };
        parent.addEventListener("abort", onParentAbort, { once: true });
        detachParent = () => parent.removeEventListener("abort", onParentAbort);
      }
      return { id, signal: controller.signal };
    },
    isLatest: (request) => request === latest,
    abort() {
      latest += 1;
      abortActive();
    },
  };
}
