import { NO_BUFFER_COMPRESS_HEADER } from "@dohc/service-http";

const STREAM_CHUNK_BYTES = 64 * 1024;
const LINK_BLOB_INFLIGHT_BYTES_PER_GRANT = 64 * 1024 * 1024;
export const LINK_BLOB_INFLIGHT_BYTES_TOTAL = 256 * 1024 * 1024;

/**
 * Answers with bytes sent in bounded chunks, each only when the transport
 * asks for it. Before every chunk `refresh` may wait, then `guard` checks
 * access with no wait before the chunk goes, so a change that commits after
 * the check can't reach the chunk. `register` receives the stream's
 * terminate, which errors it with `terminatedMessage`, and returns its
 * unregister. `release` runs once, with the bytes sent, however the stream ends.
 * An iterable source is closed with `return()` however the stream ends early.
 */
export function guardedStreamResponse(
  source: Uint8Array | AsyncIterable<Uint8Array>,
  headers: Record<string, string>,
  options: {
    register(terminate: () => void): () => void;
    release(emittedByteLength: number): void;
    terminatedMessage: string;
    refresh?(): Promise<void>;
    guard?(): void;
    signal?: AbortSignal;
  },
): Response {
  const bytes = source instanceof Uint8Array ? source : undefined;
  const chunks = bytes ? undefined : (source as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
  let offset = 0;
  let active = true;
  let unregister = (): void => undefined;
  let abort = (): void => undefined;
  const release = (): void => {
    if (!active) return;
    active = false;
    options.signal?.removeEventListener("abort", abort);
    unregister();
    void chunks?.return?.().catch(() => undefined);
    options.release(offset);
  };
  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        const terminate = (): void => {
          if (!active) return;
          release();
          controller.error(new Error(options.terminatedMessage));
        };
        unregister = options.register(terminate);
        abort = terminate;
        options.signal?.addEventListener("abort", abort, { once: true });
        if (options.signal?.aborted) abort();
      },
      async pull(controller) {
        if (!active) return;
        try {
          await options.refresh?.();
          // Ended while the refresh ran.
          if (!active) return;
          let chunk: Uint8Array | undefined;
          if (chunks) {
            const item = await chunks.next();
            if (!active) return;
            chunk = item.done ? undefined : item.value;
          } else if (offset < bytes!.byteLength)
            chunk = bytes!.subarray(offset, offset + STREAM_CHUNK_BYTES);
          options.guard?.();
          if (!chunk) {
            release();
            controller.close();
            return;
          }
          controller.enqueue(chunk);
          offset += chunk.byteLength;
        } catch (error) {
          if (!active) return;
          release();
          controller.error(error);
        }
      },
      cancel() {
        if (!active) return;
        release();
      },
    },
    // Pull only when the transport asks for another chunk. This keeps one
    // bounded view, rather than the full response, queued ahead of backpressure.
    { highWaterMark: 0 },
  );
  return new Response(body, {
    status: 200,
    headers:
      !bytes || bytes.byteLength > STREAM_CHUNK_BYTES
        ? { ...headers, [NO_BUFFER_COMPRESS_HEADER]: "1" }
        : headers,
  });
}

export function createLinkResponseStreams(
  nowMs: () => number,
  budget?: { maxTotalBytes?: number; maxPerCallerBytes?: number },
) {
  type ActiveLinkStream = {
    shareId: string;
    terminate: () => void;
  };
  const maxTotalBytes = budget?.maxTotalBytes ?? LINK_BLOB_INFLIGHT_BYTES_TOTAL;
  const maxPerCallerBytes = budget?.maxPerCallerBytes ?? LINK_BLOB_INFLIGHT_BYTES_PER_GRANT;
  // The relay runs as one process and main.ts creates one handler, so this
  // intentionally per-process registry reaches every open accountless link
  // response.
  const activeLinkStreams = new Map<string, Set<ActiveLinkStream>>();
  const activeLinkBlobBytes = new Map<string, number>();
  let totalInflightBytes = 0;
  const admitLinkBlobBytes = (grantId: string, byteLength: number): (() => void) | null => {
    const retainedBytes = activeLinkBlobBytes.get(grantId) ?? 0;
    if (
      byteLength > maxPerCallerBytes - retainedBytes ||
      byteLength > maxTotalBytes - totalInflightBytes
    ) {
      return null;
    }
    totalInflightBytes += byteLength;
    activeLinkBlobBytes.set(grantId, retainedBytes + byteLength);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      totalInflightBytes -= byteLength;
      const remaining = (activeLinkBlobBytes.get(grantId) ?? byteLength) - byteLength;
      if (remaining > 0) activeLinkBlobBytes.set(grantId, remaining);
      else activeLinkBlobBytes.delete(grantId);
    };
  };
  const registerLinkStream = (grantId: string, stream: ActiveLinkStream): (() => void) => {
    let streams = activeLinkStreams.get(grantId);
    if (!streams) {
      streams = new Set();
      activeLinkStreams.set(grantId, streams);
    }
    streams.add(stream);
    return () => {
      const registered = activeLinkStreams.get(grantId);
      if (!registered) return;
      registered.delete(stream);
      if (registered.size === 0) activeLinkStreams.delete(grantId);
    };
  };
  const terminateLinkStreamsForGrant = (grantId: string): void => {
    const streams = activeLinkStreams.get(grantId);
    if (!streams) return;
    activeLinkStreams.delete(grantId);
    for (const stream of streams) stream.terminate();
  };
  const terminateLinkStreamsForShare = (shareId: string): void => {
    const grantIds = [...activeLinkStreams]
      .filter(([, streams]) => [...streams].some((stream) => stream.shareId === shareId))
      .map(([grantId]) => grantId);
    for (const grantId of grantIds) terminateLinkStreamsForGrant(grantId);
  };
  const respondWithLinkBytes = (
    bytes: Uint8Array,
    shareId: string,
    grantId: string,
    releaseRetainedBytes: () => void,
    settleEgress: (emittedByteLength: number, settledAtMs: number) => void,
    headers: Record<string, string>,
    options?: { guard(): void; signal: AbortSignal },
  ): Response =>
    guardedStreamResponse(bytes, headers, {
      register: (terminate) => registerLinkStream(grantId, { shareId, terminate }),
      release: (emitted) => {
        releaseRetainedBytes();
        settleEgress(emitted, nowMs());
      },
      terminatedMessage: "link grant changed during stream",
      ...options,
    });

  return {
    admitLinkBlobBytes,
    registerLinkStream,
    respondWithLinkBytes,
    terminateLinkStreamsForGrant,
    terminateLinkStreamsForShare,
  };
}
