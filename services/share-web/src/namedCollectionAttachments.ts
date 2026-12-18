import { DRAIN_TIMEOUT_HEADER, readBoundedJson } from "@dohc/service-http";
import {
  AppBackendLimitError,
  parseAppBackendUploadMeta,
} from "@dohc/security-contract/app-backend";
import { namedAccountCookie } from "./namedAccountCookie";
import {
  parseNamedLiveBrowserClientLimits,
  type NamedLiveBrowserClientLimits,
} from "./namedLiveBrowserClient";
import { fromThisSite } from "./fetchSite";

export const NAMED_COLLECTION_ATTACHMENT_UPLOAD_API = "/api/named/collection-attachment/upload";
export const NAMED_COLLECTION_ATTACHMENT_READ_API = "/api/named/collection-attachment/read";
export const NAMED_COLLECTION_TARGET_HEADER = "x-dohc-collection-target";

const MAX_TARGET_HEADER_BYTES = 512;
const MAX_META_HEADER_BYTES = 4096;
const READ_REQUEST_BYTES = 4096;
const UPLOAD_RESPONSE_BYTES = 16 * 1024;
const cacheHeaders = { "cache-control": "private, no-store" };

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const isRecordId = (value: unknown): value is string | number =>
  (typeof value === "string" && value.length > 0 && value.length <= 1024) ||
  (typeof value === "number" && Number.isSafeInteger(value));

function parseAttachmentFilename(rawHeader: string | null): string {
  if (rawHeader && rawHeader.length <= MAX_META_HEADER_BYTES) {
    try {
      const parsed: unknown = JSON.parse(decodeURIComponent(rawHeader));
      if (record(parsed) && typeof parsed.name === "string" && parsed.name.trim()) {
        const sanitized = parsed.name.replace(/[\r\n\0/\\]+/gu, "_").trim();
        // Truncate by Unicode code points so surrogate pairs are never split.
        const cleaned = Array.from(sanitized).slice(0, 200).join("").trim();
        if (cleaned) return cleaned;
      }
    } catch {}
  }
  return "attachment";
}

function contentDispositionAttachment(filename: string): string {
  const safeName =
    typeof (filename as { toWellFormed?: () => string }).toWellFormed === "function"
      ? (filename as { toWellFormed(): string }).toWellFormed()
      : filename;
  const ascii =
    safeName
      .replace(/[^\x20-\x7e]/gu, "_")
      .replace(/["\\;]/gu, "_")
      .trim() || "attachment";
  let encoded: string;
  try {
    encoded = encodeURIComponent(safeName).replace(
      /[!'()*]/gu,
      (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
    );
  } catch {
    encoded = encodeURIComponent(ascii);
  }
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/**
 * Streaming upload and download proxy for browser Collection attachments.
 * Upload streams the browser's raw bytes straight to the relay without buffering
 * in share-web; download streams the relay's bytes back with strict attachment
 * download headers (`Content-Disposition: attachment`, `nosniff`, `CSP: sandbox`).
 */
export function createNamedCollectionAttachmentsClient(options: {
  relayUrl: string;
  publicOrigin: string;
  exchangeKey: string;
  limits: NamedLiveBrowserClientLimits;
  fetchRelay(request: Request): Promise<Response>;
}) {
  const limits = parseNamedLiveBrowserClientLimits(options.limits);
  const origin = new URL(options.publicOrigin);
  if (
    origin.protocol !== "https:" ||
    origin.origin !== options.publicOrigin ||
    options.exchangeKey.length < 32
  ) {
    throw new TypeError("Invalid named Collection attachments configuration.");
  }

  let pending = 0;
  const refuse = () =>
    Response.json({ ok: false, error: "not found" }, { status: 404, headers: cacheHeaders });
  const unavailable = () => new Response(null, { status: 503, headers: cacheHeaders });
  const rateLimited = () =>
    Response.json(
      { ok: false, error: "too many requests", code: "share_access_rate_limited" },
      { status: 429, headers: cacheHeaders },
    );
  const signedOut = () =>
    Response.json(
      { ok: false, error: "signed out", code: "signed_out" },
      { status: 401, headers: cacheHeaders },
    );

  function admitHeaders(
    request: Request,
    expectedPath: string,
    requireJson: boolean,
  ): string | Response {
    const url = new URL(request.url);
    if (
      url.pathname !== expectedPath ||
      url.search ||
      request.method !== "POST" ||
      request.signal.aborted ||
      request.headers.get("host") !== origin.host ||
      !fromThisSite(request) ||
      request.headers.get("origin") !== options.publicOrigin ||
      (requireJson &&
        request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
          "application/json")
    ) {
      return refuse();
    }
    const cookie = namedAccountCookie(request.headers.get("cookie"), options.publicOrigin);
    if (!cookie) return signedOut();
    if (pending >= limits.maxPendingRequests) return rateLimited();
    return cookie;
  }

  return {
    async upload(request: Request): Promise<Response> {
      const admitted = admitHeaders(request, NAMED_COLLECTION_ATTACHMENT_UPLOAD_API, false);
      if (admitted instanceof Response) return admitted;
      const cookie = admitted;

      const rawTarget = request.headers.get(NAMED_COLLECTION_TARGET_HEADER);
      const rawMeta = request.headers.get("x-dohc-app-meta");
      if (
        !rawTarget ||
        rawTarget.length > MAX_TARGET_HEADER_BYTES ||
        !rawMeta ||
        rawMeta.length > MAX_META_HEADER_BYTES
      ) {
        return refuse();
      }
      let targetObj: unknown;
      let metaObj: unknown;
      try {
        targetObj = JSON.parse(rawTarget);
        metaObj = JSON.parse(decodeURIComponent(rawMeta));
      } catch {
        return refuse();
      }
      const targetKeys = record(targetObj) ? Object.keys(targetObj) : [];
      if (
        !record(targetObj) ||
        targetKeys.length !== 1 ||
        (targetKeys[0] !== "grantId" && targetKeys[0] !== "workspaceId") ||
        typeof targetObj[targetKeys[0]!] !== "string" ||
        !record(metaObj) ||
        typeof metaObj.datasetId !== "string" ||
        typeof metaObj.tableId !== "string" ||
        typeof metaObj.fieldId !== "string" ||
        typeof metaObj.revision !== "number" ||
        typeof metaObj.revisionSha256 !== "string"
      ) {
        return refuse();
      }
      let parsedUpload: ReturnType<typeof parseAppBackendUploadMeta>;
      try {
        parsedUpload = parseAppBackendUploadMeta({
          authorityRevision: metaObj.revision,
          idempotencyKey: metaObj.idempotencyKey,
          name: metaObj.name,
          contentType: metaObj.contentType,
          byteLength: metaObj.byteLength,
        });
      } catch (error) {
        if (error instanceof AppBackendLimitError) {
          return Response.json(
            { ok: false, code: "payload_too_large", message: error.message },
            { status: 413, headers: cacheHeaders },
          );
        }
        return refuse();
      }

      const timeoutMs = Math.max(
        limits.timeoutMs,
        60_000 + Math.ceil(parsedUpload.byteLength / 131.072),
      );
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(new DOMException("Timeout", "TimeoutError")),
        timeoutMs,
      );
      timer.unref();
      const signal = AbortSignal.any([request.signal, controller.signal]);
      pending += 1;
      try {
        const relayInit: RequestInit & { duplex?: "half" } = {
          method: "POST",
          redirect: "manual",
          signal,
          body: request.body,
          ...(request.body ? { duplex: "half" } : {}),
          headers: {
            cookie,
            origin: options.publicOrigin,
            "x-dohc-relay-exchange-key": options.exchangeKey,
            [NAMED_COLLECTION_TARGET_HEADER]: JSON.stringify(targetObj),
            "x-dohc-app-meta": rawMeta,
            "content-type": "application/octet-stream",
          },
        };
        const response = await options.fetchRelay(
          new Request(
            new URL("/sync/live/named-collection-attachment/upload", options.relayUrl),
            relayInit,
          ),
        );
        try {
          if (response.redirected || response.headers.has("location")) return refuse();
          if (response.status >= 500 || response.status === 429) return unavailable();
          if (
            response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
              "application/json" ||
            ![200, 400, 404, 409, 413].includes(response.status)
          ) {
            return refuse();
          }
          const result = await readBoundedJson(response, UPLOAD_RESPONSE_BYTES, signal);
          if (
            !record(result) ||
            (response.status === 200
              ? Object.keys(result).sort().join() !== "ok,result" ||
                result.ok !== true ||
                !record(result.result)
              : result.ok !== false || typeof result.code !== "string")
          ) {
            return refuse();
          }
          if (response.status === 404) return refuse();
          const detail =
            typeof result.message === "string"
              ? result.message
              : typeof result.error === "string"
                ? result.error
                : undefined;
          return Response.json(
            response.status === 200
              ? result
              : {
                  ok: false,
                  code: result.code,
                  ...(detail !== undefined ? { message: detail } : {}),
                },
            { status: response.status, headers: cacheHeaders },
          );
        } finally {
          await response.body?.cancel().catch(() => {});
        }
      } catch {
        return request.signal.aborted ? refuse() : unavailable();
      } finally {
        clearTimeout(timer);
        pending -= 1;
      }
    },

    async read(request: Request): Promise<Response> {
      const admitted = admitHeaders(request, NAMED_COLLECTION_ATTACHMENT_READ_API, true);
      if (admitted instanceof Response) return admitted;
      const cookie = admitted;

      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(new DOMException("Timeout", "TimeoutError")),
        limits.timeoutMs,
      );
      timer.unref();
      const signal = AbortSignal.any([request.signal, controller.signal]);
      pending += 1;
      let handedToStream = false;
      const release = () => {
        clearTimeout(timer);
        pending -= 1;
      };

      try {
        const input = await readBoundedJson(request, READ_REQUEST_BYTES, signal);
        const keyShape = record(input) ? Object.keys(input).sort().join() : "";
        const isGrant = keyShape === "datasetId,fieldId,fileId,grantId,recordId,tableId";
        const isWorkspace = keyShape === "datasetId,fieldId,fileId,recordId,tableId,workspaceId";
        if (
          !record(input) ||
          (!isGrant && !isWorkspace) ||
          typeof input.datasetId !== "string" ||
          typeof input.tableId !== "string" ||
          !isRecordId(input.recordId) ||
          typeof input.fieldId !== "string" ||
          typeof input.fileId !== "string" ||
          (isGrant ? typeof input.grantId !== "string" : typeof input.workspaceId !== "string")
        ) {
          return refuse();
        }

        const relayPayload = {
          ...(isGrant ? { grantId: input.grantId } : { workspaceId: input.workspaceId }),
          args: {
            datasetId: input.datasetId,
            tableId: input.tableId,
            recordId: input.recordId,
            fieldId: input.fieldId,
            fileId: input.fileId,
          },
        };
        const response = await options.fetchRelay(
          new Request(new URL("/sync/live/named-collection-attachment/read", options.relayUrl), {
            method: "POST",
            redirect: "manual",
            signal,
            body: JSON.stringify(relayPayload),
            headers: {
              cookie,
              origin: options.publicOrigin,
              "x-dohc-relay-exchange-key": options.exchangeKey,
              "content-type": "application/json",
            },
          }),
        );
        if (response.redirected || response.headers.has("location")) {
          await response.body?.cancel().catch(() => {});
          return refuse();
        }
        if (response.status >= 500 || response.status === 429) {
          await response.body?.cancel().catch(() => {});
          return unavailable();
        }
        if (response.status !== 200 || !response.body) {
          await response.body?.cancel().catch(() => {});
          return refuse();
        }

        try {
          // Headers arrived; switch from the initial timer to a per-chunk idle
          // timeout and signal the HTTP server to apply its drain timeout so a
          // stalled reader or upstream never holds a concurrency slot forever.
          clearTimeout(timer);
          const filename = parseAttachmentFilename(response.headers.get("x-dohc-app-file"));
          const headers = new Headers({
            "content-type": "application/octet-stream",
            "content-disposition": contentDispositionAttachment(filename),
            "x-content-type-options": "nosniff",
            "content-security-policy": "sandbox",
            "cache-control": "private, no-store",
            [DRAIN_TIMEOUT_HEADER]: "1",
          });
          const contentLength = response.headers.get("content-length");
          if (contentLength && /^\d+$/u.test(contentLength)) {
            headers.set("content-length", contentLength);
          }

          const reader = response.body.getReader();
          let released = false;
          let timedOut: DOMException | null = null;
          let idleTimer: ReturnType<typeof setTimeout> | null = null;
          const clearIdle = () => {
            if (idleTimer !== null) {
              clearTimeout(idleTimer);
              idleTimer = null;
            }
          };
          const finish = () => {
            clearIdle();
            if (released) return;
            released = true;
            pending -= 1;
          };
          const armIdle = (streamController: ReadableStreamDefaultController<Uint8Array>) => {
            clearIdle();
            idleTimer = setTimeout(() => {
              const timeoutError = new DOMException("Timeout", "TimeoutError");
              timedOut = timeoutError;
              controller.abort(timeoutError);
              void reader.cancel(timeoutError).catch(() => {});
              finish();
              try {
                streamController.error(timeoutError);
              } catch {}
            }, limits.timeoutMs);
            idleTimer.unref();
          };
          const stream = new ReadableStream<Uint8Array>({
            async pull(streamController) {
              armIdle(streamController);
              try {
                const chunk = await reader.read();
                clearIdle();
                if (timedOut) {
                  finish();
                  try {
                    streamController.error(timedOut);
                  } catch {}
                  return;
                }
                if (chunk.done) {
                  finish();
                  streamController.close();
                  return;
                }
                streamController.enqueue(chunk.value);
              } catch (error) {
                finish();
                try {
                  streamController.error(timedOut ?? error);
                } catch {}
              }
            },
            async cancel(reason) {
              clearIdle();
              try {
                await reader.cancel(reason).catch(() => {});
              } finally {
                finish();
              }
            },
          });
          handedToStream = true;
          return new Response(stream, { status: 200, headers });
        } catch (error) {
          await response.body.cancel().catch(() => {});
          throw error;
        }
      } catch {
        return request.signal.aborted ? refuse() : unavailable();
      } finally {
        if (!handedToStream) release();
      }
    },
  };
}
