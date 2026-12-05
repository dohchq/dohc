import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { DRAIN_TIMEOUT_HEADER, pipeResponseBody } from "./pipeResponseBody";
import type { RequestLog } from "./requestLog";

const gzipAsync = promisify(gzip);
const MIN_COMPRESS_BYTES = 1024;
const MAX_COMPRESS_BYTES = 4 * 1024 * 1024;
const GZIP_LEVEL = 5;

export interface ServeFetchHandlerOptions {
  handler: (request: Request) => Promise<Response>;
  /** The most request-body bytes a handler may read for this URL before the upload is refused. */
  maxBodyBytes: (url: URL) => number;
  /**
   * The body bytes that unanswered requests may have read at once, in all and
   * for one caller. A request whose next bytes would pass either is refused as
   * busy. Unbounded without it.
   */
  bodiesInFlight?: {
    maxBytes: number;
    maxBytesPerCaller: number;
    /**
     * Names the credential a request presents, the same for each way of
     * presenting it, so one caller cannot take several shares.
     */
    caller: (headers: Headers) => string;
  };
  /**
   * Dispatch without the adapter's size and receipt bounds, for any method.
   * These handlers must authenticate before reading and bound body size and
   * receipt time themselves. A GET or HEAD reaches them with no body, and any
   * upload it carries stays unread.
   */
  streamBody?: (url: URL, method: string) => boolean;
  /**
   * Whether a request only waits for news, as a long poll does. A shutdown closes its connection at once.
   * Any other request gets the grace period to finish.
   */
  waits?: (url: URL, method: string) => boolean;
  /** The answer to an upload that crosses the cap; the socket closes after it flushes. */
  oversized: (url: URL, size: { limit: number; bytes: number; declared: boolean }) => Response;
  /** The answer when the handler throws. */
  failure: (url: URL) => Response;
  /** The answer to an upload that does not arrive in time; a bare 408 without it. */
  timedOut?: (url: URL) => Response;
  /** The answer to an upload refused because bodies in flight are at their budget; a bare 503 without it. */
  busy?: (url: URL) => Response;
  /** Sets request headers the handler trusts, such as the client address. */
  prepareHeaders?: (headers: Headers, incoming: IncomingMessage, url: URL) => void;
  /** Gets one line for each answer, naming the route the handler marked. */
  requestLog?: Pick<RequestLog, "write">;
  /**
   * Whether a 200 JSON or text response may be gzip-compressed when the client
   * accepts gzip. Leave unset to pass raw bytes through untouched.
   */
  compress?: (url: URL, request: Request, response: Response) => boolean;
}

/**
 * The request signal's abort reason when its connection closes while the server is listening, as when the client leaves.
 * A connection closed at shutdown, after the server stops listening, aborts without it.
 */
export class ClientClosedRequest extends DOMException {
  constructor() {
    super("The client closed the request", "AbortError");
  }
}

/**
 * The request signal's abort reason, and its body's error, when the server refused the body. The server sends its own
 * refusal, and the handler's answer to that request is never sent.
 */
export class RefusedRequest extends DOMException {}

const BODY_RECEIPT_MS = 300_000;
const REFUSAL_LINGER_MS = 2_000;
// The stream window a body read on demand already holds.
const READ_FIRST_BYTES = 64 * 1024;

/**
 * Says whether a request is a read that waits for news. Such a read names the longest time it may wait, in
 * milliseconds, in one of `fields` of its query.
 */
export const waitsOnQuery =
  (...fields: string[]) =>
  (url: URL, method: string): boolean =>
    method === "GET" && fields.some((field) => Number(url.searchParams.get(field)) > 0);

// For each server, the requests each of its connections has not answered yet: those that only wait, and the rest.
type Unanswered = { waiting: number; working: number };
const unansweredByServer = new WeakMap<Server, Map<Socket, Unanswered>>();

/**
 * Closes each connection whose unanswered requests all only wait. One that also carries a working request is
 * left alone: closing it would end that request too. `closeServer` calls this once the server has stopped
 * listening, and again while it closes.
 */
export function closeWaitingConnections(server: Server): void {
  for (const [socket, unanswered] of unansweredByServer.get(server) ?? [])
    if (unanswered.waiting > 0 && unanswered.working === 0) socket.destroy();
}

/**
 * How long a connection may wait between requests. A gateway in front keeps its connections to a server
 * and sends later requests on them. If the server closes one first, the gateway can already have sent a
 * request on it. That request is lost and the gateway answers 502. Caddy keeps an unused connection for two
 * minutes and Node closes one after five seconds, so a server waits longer than its gateway does.
 */
const IDLE_CONNECTION_MS = 150_000;

/**
 * A node:http server over a fetch-style handler. The handler starts as soon
 * as the headers arrive, and a body is read only as the handler reads it, so
 * a handler that refuses its caller first never receives the upload. A body
 * capped at one stream window costs no more read in full, so it arrives whole
 * before its handler runs, and a slow sender holds no slot its handler takes.
 * Bodies are bounded in size and receipt time, and bodies read on demand also
 * in bytes in flight, unless a handler opts into bounding its own stream. Raw
 * bytes pass through untouched in both directions. A client disconnect aborts
 * the request signal.
 */
export function serveFetchHandler(options: ServeFetchHandlerOptions): Server {
  let bytesInFlight = 0;
  const callerBytesInFlight = new Map<string, number>();
  const unanswered = new Map<Socket, Unanswered>();
  // Headers stay bounded to 60s; the adapter or a streaming handler bounds the body.
  const server = createServer(
    { requestTimeout: 0, headersTimeout: 60_000, keepAliveTimeout: IDLE_CONNECTION_MS },
    (incoming, outgoing) => {
      let url: URL;
      try {
        url = new URL(incoming.url ?? "/", `http://${incoming.headers.host ?? "localhost"}`);
      } catch {
        outgoing.destroy();
        return;
      }
      const arrivedAtMs = Date.now();
      const method = incoming.method ?? "GET";
      if (options.waits) {
        // A connection can carry several unanswered requests at once, so each is counted, not the connection.
        const { socket } = incoming;
        const kind = options.waits(url, method) ? "waiting" : "working";
        const counts = unanswered.get(socket) ?? { waiting: 0, working: 0 };
        unanswered.set(socket, counts);
        counts[kind] += 1;
        outgoing.once("close", () => {
          counts[kind] -= 1;
          if (counts.waiting === 0 && counts.working === 0) unanswered.delete(socket);
        });
      }
      let answered = false;
      let draining = false;
      let reserved = 0;
      let caller = "";
      const release = () => {
        if (reserved === 0) return;
        bytesInFlight -= reserved;
        const left = (callerBytesInFlight.get(caller) ?? 0) - reserved;
        if (left > 0) callerBytesInFlight.set(caller, left);
        else callerBytesInFlight.delete(caller);
        reserved = 0;
      };
      let request: Request | undefined;
      const answer = (response: Response, closeAfter?: IncomingMessage): Promise<void> => {
        if (answered || draining)
          return response.body?.cancel().catch(() => undefined) ?? Promise.resolve();
        answered = true;
        release();
        options.requestLog?.write(request, method, response.status, arrivedAtMs);
        return writeResponse(
          response,
          outgoing,
          closeAfter,
          options.compress && request ? { url, request, allow: options.compress } : undefined,
        );
      };
      const disconnect = new AbortController();
      // A server that has stopped listening is shutting down and closes its own connections.
      const closed = () =>
        disconnect.abort(server.listening ? new ClientClosedRequest() : undefined);
      outgoing.once("close", () => {
        release();
        closed();
      });
      incoming.on("error", () => {
        closed();
        outgoing.destroy();
      });
      const headers = new Headers(incoming.headers as Record<string, string>);
      options.prepareHeaders?.(headers, incoming, url);
      const hasBody = method !== "GET" && method !== "HEAD";
      // A request that frames no body reaches its handler with a null body.
      const framed =
        incoming.headers["transfer-encoding"] !== undefined ||
        Number(incoming.headers["content-length"] ?? 0) > 0;
      const upload = () =>
        Readable.toWeb(incoming, {
          strategy: { highWaterMark: 64 * 1024, size: (chunk: Uint8Array) => chunk.byteLength },
        }) as ReadableStream<Uint8Array>;
      let body: ReadableStream<Uint8Array> | null = null;
      let readFirst = false;
      if (options.streamBody?.(url, method)) {
        body = hasBody ? upload() : null;
      } else if (hasBody && framed) {
        const maxBodyBytes = options.maxBodyBytes(url);
        readFirst = maxBodyBytes <= READ_FIRST_BYTES;
        const declared = Number(incoming.headers["content-length"]);
        if (Number.isFinite(declared) && declared > maxBodyBytes) {
          void answer(
            options.oversized(url, { limit: maxBodyBytes, bytes: declared, declared: true }),
            incoming,
          );
          return;
        }
        const refuse = (response: Response, reason: RefusedRequest): RefusedRequest => {
          clearTimeout(bodyTimer);
          disconnect.abort(reason);
          void answer(response, incoming);
          return reason;
        };
        const bodyTimer = setTimeout(() => {
          draining = false;
          bounded.abort(
            refuse(
              options.timedOut?.(url) ?? new Response(null, { status: 408 }),
              new RefusedRequest("Request body timed out", "TimeoutError"),
            ),
          );
        }, BODY_RECEIPT_MS);
        bodyTimer.unref();
        const clearBodyTimer = () => clearTimeout(bodyTimer);
        incoming.once("end", clearBodyTimer);
        incoming.once("close", clearBodyTimer);
        outgoing.once("close", clearBodyTimer);
        const bounded = new AbortController();
        let received = 0;
        const tooLarge = () =>
          refuse(
            options.oversized(url, { limit: maxBodyBytes, bytes: received, declared: false }),
            new RefusedRequest("Request body too large", "AbortError"),
          );
        // A caller refused for the budget has passed its handler's check. Its client may read
        // nothing until it has sent the whole body, so the rest is read and dropped before the answer.
        const drain = async (source: ReadableStream<Uint8Array>) => {
          if (!draining) return;
          const reader = source.getReader();
          for (;;) {
            const next = await reader.read().catch(() => null);
            if (next === null || !draining) return;
            if (next.done) break;
            received += next.value.byteLength;
            if (received > maxBodyBytes) {
              draining = false;
              tooLarge();
              return;
            }
          }
          clearTimeout(bodyTimer);
          draining = false;
          void answer(options.busy?.(url) ?? new Response(null, { status: 503 }));
        };
        const source = upload();
        const counted = new TransformStream<Uint8Array, Uint8Array>({
          start(controller) {
            bounded.signal.addEventListener(
              "abort",
              () => controller.error(bounded.signal.reason),
              {
                once: true,
              },
            );
          },
          transform(chunk, controller) {
            received += chunk.byteLength;
            if (received > maxBodyBytes) {
              controller.error(tooLarge());
              return;
            }
            const budget = options.bodiesInFlight;
            if (budget && !readFirst) {
              if (reserved === 0) caller = budget.caller(headers);
              const callerBytes = callerBytesInFlight.get(caller) ?? 0;
              if (
                bytesInFlight + chunk.byteLength > budget.maxBytes ||
                callerBytes + chunk.byteLength > budget.maxBytesPerCaller
              ) {
                const reason = new RefusedRequest(
                  "Request bodies in flight are at their budget",
                  "AbortError",
                );
                draining = true;
                release();
                disconnect.abort(reason);
                controller.error(reason);
                return;
              }
              bytesInFlight += chunk.byteLength;
              callerBytesInFlight.set(caller, callerBytes + chunk.byteLength);
              reserved += chunk.byteLength;
            }
            controller.enqueue(chunk);
          },
        });
        // A handler that stops reading early still answers before the connection closes.
        void source.pipeTo(counted.writable, { preventCancel: true }).catch(() => drain(source));
        body = counted.readable;
      }
      const start = (body: ReadableStream<Uint8Array> | ArrayBuffer | null) => {
        const init: RequestInit & { duplex: "half" } = {
          method,
          headers,
          signal: disconnect.signal,
          body,
          duplex: "half",
        };
        try {
          request = new Request(url, init);
        } catch {
          incoming.destroy();
          outgoing.destroy();
          return;
        }
        // A refusal may leave the upload still arriving. Flush its response
        // before closing the connection; never drain an unauthenticated upload.
        void options
          .handler(request)
          .then((response) => answer(response, incoming.complete ? undefined : incoming))
          .catch(() => {
            if (!outgoing.destroyed) void answer(options.failure(url), incoming);
          });
      };
      if (body && readFirst) {
        // A refused or abandoned read has already been answered or closed.
        void new Response(body).arrayBuffer().then(
          (bytes) => start(bytes.byteLength > 0 ? bytes : null),
          () => undefined,
        );
      } else start(body);
    },
  );
  unansweredByServer.set(server, unanswered);
  return server;
}

interface CompressContext {
  readonly url: URL;
  readonly request: Request;
  readonly allow: (url: URL, request: Request, response: Response) => boolean;
}

function acceptsGzip(header: string | null): boolean {
  if (!header) return false;
  let wildcard: number | null = null;
  let explicit: number | null = null;
  for (const part of header.split(",")) {
    const [rawName, ...params] = part.trim().split(";");
    const name = rawName?.trim().toLowerCase();
    if (name !== "gzip" && name !== "x-gzip" && name !== "*") continue;
    const qParam = params.map((p) => p.trim().toLowerCase()).find((p) => p.startsWith("q="));
    const parsed = qParam ? Number(qParam.slice(2)) : 1;
    const q = Number.isFinite(parsed) ? parsed : 0;
    if (name === "*") wildcard = Math.max(wildcard ?? -1, q);
    else explicit = Math.max(explicit ?? -1, q);
  }
  return explicit !== null ? explicit > 0 : (wildcard ?? 0) > 0;
}

function isCompressibleType(contentType: string | null): boolean {
  const media = contentType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return media === "application/json" || media.startsWith("text/") || media.endsWith("+json");
}

function appendVaryAcceptEncoding(outgoing: ServerResponse): void {
  const existing = outgoing.getHeader("vary");
  if (!existing) return void outgoing.setHeader("vary", "Accept-Encoding");
  const list = (Array.isArray(existing) ? existing.join(",") : String(existing))
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (!list.some((item) => item.toLowerCase() === "accept-encoding" || item === "*"))
    outgoing.setHeader("vary", [...list, "Accept-Encoding"].join(", "));
}

async function writeCompressedOrRaw(
  response: Response,
  outgoing: ServerResponse,
  wantsGzip: boolean,
): Promise<void> {
  if (!response.body) return void outgoing.end();
  const rawLength = response.headers.get("content-length");
  const declared = rawLength !== null && rawLength !== "" ? Number(rawLength) : Number.NaN;
  if (
    !wantsGzip ||
    (Number.isFinite(declared) && (declared < MIN_COMPRESS_BYTES || declared > MAX_COMPRESS_BYTES))
  )
    return pipeResponseBody(response, outgoing);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let handedOff = false;
  try {
    while (!outgoing.destroyed) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(next.value);
      total += next.value.byteLength;
      if (total > MAX_COMPRESS_BYTES) {
        handedOff = true;
        outgoing.removeHeader("content-length");
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
          },
          async pull(controller) {
            const rest = await reader.read();
            if (rest.done) {
              reader.releaseLock();
              controller.close();
            } else controller.enqueue(rest.value);
          },
          async cancel() {
            await reader.cancel().catch(() => undefined);
            reader.releaseLock();
          },
        });
        return await pipeResponseBody(new Response(stream), outgoing);
      }
    }
    if (outgoing.destroyed) return;
    const raw = Buffer.concat(chunks, total);
    const zipped =
      raw.byteLength >= MIN_COMPRESS_BYTES ? await gzipAsync(raw, { level: GZIP_LEVEL }) : null;
    if (outgoing.destroyed) return;
    const out = zipped && zipped.byteLength < raw.byteLength ? zipped : raw;
    if (out === zipped) outgoing.setHeader("content-encoding", "gzip");
    outgoing.setHeader("content-length", String(out.byteLength));
    outgoing.end(out);
  } catch {
    if (!outgoing.destroyed) outgoing.destroy();
  } finally {
    if (!handedOff) {
      if (!outgoing.writableFinished) await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
}

async function writeResponse(
  response: Response,
  outgoing: ServerResponse,
  closeAfter?: IncomingMessage,
  compress?: CompressContext,
): Promise<void> {
  if (outgoing.destroyed) {
    await response.body?.cancel().catch(() => undefined);
    return;
  }
  outgoing.statusCode = response.status;
  for (const [key, value] of response.headers) {
    if (key !== "set-cookie" && key !== DRAIN_TIMEOUT_HEADER) outgoing.setHeader(key, value);
  }
  const setCookies = response.headers.getSetCookie();
  if (setCookies.length > 0) outgoing.setHeader("set-cookie", setCookies);
  if (closeAfter) {
    // Flush the refusal and close our side, leaving the rest of the upload
    // unread. Node would destroy the connection as soon as the answer flushes;
    // bytes the client is still sending would then reset it, which can discard
    // the answer before the client reads it. Drop the connection a moment later.
    const socket = closeAfter.socket;
    socket.destroySoon = () => {
      socket.end();
      setTimeout(() => socket.destroy(), REFUSAL_LINGER_MS).unref();
    };
    outgoing.setHeader("connection", "close");
    outgoing.end(Buffer.from(await response.arrayBuffer()));
    return;
  }
  const mayCompress =
    compress !== undefined &&
    response.status === 200 &&
    response.body !== null &&
    compress.request.method !== "HEAD" &&
    !response.headers.has("content-encoding") &&
    !response.headers.has("etag") &&
    !response.headers.has(DRAIN_TIMEOUT_HEADER) &&
    isCompressibleType(response.headers.get("content-type")) &&
    compress.allow(compress.url, compress.request, response);
  if (mayCompress) {
    appendVaryAcceptEncoding(outgoing);
    await writeCompressedOrRaw(
      response,
      outgoing,
      acceptsGzip(compress.request.headers.get("accept-encoding")),
    );
    return;
  }
  await pipeResponseBody(response, outgoing);
}
