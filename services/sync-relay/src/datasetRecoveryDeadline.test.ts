import { afterEach, expect, it, vi } from "vitest";
import { createDatasetRoutes } from "./datasetRoutes";
import type { RelayDatasetHost } from "./datasetHost";
import type { SyncRelayStorage } from "./storage";

const cursor = {
  workspaceId: "w",
  datasetId: "d",
  hostEpoch: "h",
  approvedRevisionHash: "a".repeat(64),
  revision: 1,
  digest: "b".repeat(64),
};
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
function request(body: ReadableStream<Uint8Array>, signal?: AbortSignal) {
  return new Request("https://relay/sync/w/datasets/d/imports/t", {
    method: "POST",
    body,
    signal,
    duplex: "half",
    headers: {
      "content-type": "application/octet-stream",
      "x-dohc-dataset-source-cursor": JSON.stringify(cursor),
      "x-dohc-dataset-manifest-sha256": "c".repeat(64),
    },
  } as RequestInit);
}
function route(
  run: (input: { stream: AsyncIterable<Uint8Array>; signal: AbortSignal }) => Promise<unknown>,
  unavailable = new AbortController(),
) {
  const handler = createDatasetRoutes(
    {
      importRecovery: (_auth: unknown, input: Parameters<typeof run>[0]) => run(input),
    } as unknown as RelayDatasetHost,
    {
      workspaces: { isOwnedBy: () => true },
      unavailable: unavailable.signal,
    } as unknown as SyncRelayStorage,
    { nowMs: () => 1 },
  );
  return (req: Request) =>
    handler(
      req,
      { route: "dataset", workspaceId: "w", datasetId: "d", transferId: "t", action: "import" },
      { kind: "named", workspaceId: "w", userId: "owner" },
    );
}

it("cancels a stalled body and never completes installation", async () => {
  vi.useFakeTimers();
  const cancel = vi.fn();
  const handle = route(async ({ stream, signal }) => {
    for await (const _chunk of stream) {
      /* Consume until stalled. */
    }
    signal.throwIfAborted();
    return { installed: true };
  });
  const result = handle(request(new ReadableStream({ cancel }))).catch((error) => error);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(await result).toMatchObject({
    code: "server_busy",
    message: "No bytes arrived for 120000 ms.",
  });
  expect(cancel).toHaveBeenCalledOnce();
});

it("bounds processing after a progressing body has finished", async () => {
  vi.useFakeTimers();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
    },
  });
  const handle = route(async ({ stream, signal }) => {
    for await (const _chunk of stream) {
      /* Stage bytes. */
    }
    signal.throwIfAborted();
    await new Promise<void>((_resolve, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
    );
    return { installed: true };
  });
  const result = handle(request(body)).catch((error) => error);
  await vi.advanceTimersByTimeAsync(60_000);
  controller.enqueue(Uint8Array.of(1));
  await vi.advanceTimersByTimeAsync(60_000);
  controller.close();
  let settled = false;
  void result.then(() => {
    settled = true;
  });
  await vi.advanceTimersByTimeAsync(119_999);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await result).toMatchObject({
    code: "server_busy",
    message: "No bytes arrived for 120000 ms.",
  });
  expect(vi.getTimerCount()).toBe(0);
});
