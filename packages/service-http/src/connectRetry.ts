import { setTimeout as delay } from "node:timers/promises";
import { holdSource } from "./holdSource";

const RETRYABLE_CONNECT_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

export interface ConnectRetryOptions {
  timeoutMs?: number;
  intervalMs?: number;
  /** Resends a request's body, buffering it; a function chooses per request. */
  retryRequestBody?: boolean | ((request: Request) => boolean);
}

function isPreConnectError(error: unknown, seen = new Set<unknown>()): boolean {
  if (!error || typeof error !== "object" || seen.has(error)) return false;
  seen.add(error);
  const record = error as { code?: unknown; cause?: unknown; errors?: unknown };
  if (typeof record.code === "string" && RETRYABLE_CONNECT_CODES.has(record.code)) return true;
  if (Array.isArray(record.errors) && record.errors.length > 0) {
    return record.errors.every((item) => isPreConnectError(item, seen));
  }
  return record.cause !== undefined && isPreConnectError(record.cause, seen);
}

export function withConnectRetry(
  send: typeof fetch,
  options: ConnectRetryOptions = {},
): typeof fetch {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const intervalMs = options.intervalMs ?? 200;
  const retryRequestBody = options.retryRequestBody ?? false;

  return async (input, init) => {
    const isRequest = input instanceof Request;
    const signal = init?.signal === undefined && isRequest ? input.signal : init?.signal;
    const canRetry = isRequest
      ? (input.body === null ||
          (typeof retryRequestBody === "function" ? retryRequestBody(input) : retryRequestBody)) &&
        !input.bodyUsed
      : !(init?.body instanceof ReadableStream);
    // The caller can still cancel while the answer is being read.
    const answered = (response: Response) => {
      if (isRequest && response.body) holdSource(response.body, input);
      return response;
    };
    if (!canRetry) return answered(await send(input, init));

    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        // A copy's own signal isn't reliable, so each try carries the original's.
        return answered(
          await (isRequest ? send(input.clone(), { ...init, signal }) : send(input, init)),
        );
      } catch (error) {
        const remaining = deadline - Date.now();
        if (signal?.aborted || remaining <= 0 || !isPreConnectError(error)) throw error;
        if (intervalMs > 0) {
          try {
            await delay(Math.min(intervalMs, remaining), undefined, {
              signal: signal ?? undefined,
              ref: false,
            });
          } catch (cause) {
            if (!signal?.aborted) throw cause;
          }
        } else {
          // A synchronous failure must still yield to a queued cancellation.
          await Promise.resolve();
        }
        if (signal?.aborted) throw error;
      }
    }
  };
}
