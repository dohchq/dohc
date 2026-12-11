import { AppBackendLimitError, appBackendLimit } from "@dohc/security-contract/app-backend";
import { badRequest, relayError } from "./errors";

const SLICE_BYTES = 1024 * 1024;

/**
 * An octet-stream request body in slices of at most 1 MiB. `check` runs
 * before each read. The idle deadline starts with the first read and renews
 * with each chunk and once the body ends. A body that differs from
 * `byteLength` is refused. `signal` aborts on the caller's signal or the
 * idle deadline, and cancels the read.
 */
export function streamedBody(
  request: Request,
  options: {
    refusal: string;
    idleMs: number;
    byteLength?: number;
    signal: AbortSignal;
    check(): void;
  },
) {
  const body = request.body;
  if (request.headers.get("content-type") !== "application/octet-stream" || !body)
    throw badRequest(options.refusal);
  const idle = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const renew = () => {
    clearTimeout(timer);
    timer = setTimeout(
      () => idle.abort(relayError("server_busy", `No bytes arrived for ${options.idleMs} ms.`)),
      options.idleMs,
    );
    timer.unref();
  };
  const signal = AbortSignal.any([options.signal, idle.signal]);
  async function* chunks() {
    const reader = body!.getReader();
    const aborted = () => void reader.cancel().catch(() => {});
    signal.addEventListener("abort", aborted, { once: true });
    const expected = options.byteLength;
    let received = 0;
    renew();
    try {
      for (;;) {
        signal.throwIfAborted();
        options.check();
        const item = await reader.read();
        signal.throwIfAborted();
        if (item.done) break;
        if (item.value.byteLength) renew();
        received += item.value.byteLength;
        if (expected !== undefined && received > expected)
          throw new AppBackendLimitError(
            appBackendLimit("Attachment upload", expected, received, "bytes", true),
          );
        for (let offset = 0; offset < item.value.byteLength; offset += SLICE_BYTES)
          yield item.value.subarray(offset, offset + SLICE_BYTES);
      }
      if (expected !== undefined && received !== expected)
        throw badRequest(`The file ended after ${received} of its ${expected} bytes.`);
    } finally {
      renew();
      signal.removeEventListener("abort", aborted);
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  return { chunks: chunks(), signal, end: () => clearTimeout(timer) };
}
