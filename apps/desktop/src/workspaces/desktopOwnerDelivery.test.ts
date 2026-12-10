import { LIVE_FRAME_DECLARED_SUBMIT_MAX_BYTES } from "@dohc/live-session-contract/live-frame";
import { resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { parseDesktopOwnerDeliveryConfig, startDesktopOwnerDelivery } from "./desktopOwnerDelivery";
import type { OwnerYDocDrainResult } from "./ownerYDocOutbox";
const binding = {
  workspaceId: "workspace",
  mainVersionId: "main",
  objectId: "object",
  lineageClaimId: "a".repeat(64),
  currentPath: "a.md",
  selectorPaths: ["a.md"],
  restoreFenceGeneration: 1,
};
const frames = {
  receive: {
    maxFrameBytes: LIVE_FRAME_DECLARED_SUBMIT_MAX_BYTES,
    maxStateVectorBytes: 1024,
    maxUpdateBytes: 4096,
    maxSyncBytes: 4096,
  },
  maxQueuedBytes: 4096,
  maxQueuedFrames: 32,
  maxControlBytes: 4096,
  maxControlFrames: 8,
  maxAssemblyBytes: 4096,
};
const config = {
  version: 1,
  nativeConfigPath: resolve("test", "native-owner.json"),
  nativeClient: { aggregateBytes: 100_000_000, maxUploads: 2 },
  relayUrl: "https://relay.example.test",
  frames,
  attemptTimeoutMs: 10_000,
  retryDelayMs: 2500,
  documents: [{ binding, relayDatabaseNamespace: "namespace" }],
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
afterEach(() => vi.useRealTimers());

it("accepts only explicit owner document targets and unchanged frame budgets", () => {
  const parsed = parseDesktopOwnerDeliveryConfig(config);
  expect(parsed.documents).toEqual(config.documents);
  expect(parsed.frames).toEqual(frames);
  for (const changed of [
    { ...config, version: 2 },
    { ...config, documents: [] },
    { ...config, bearer: "forbidden" },
    { ...config, documents: [config.documents[0], config.documents[0]] },
    { ...config, retryDelayMs: 0 },
    { ...config, relayUrl: "https://user:password@relay.example.test" },
    { ...config, nativeConfigPath: "native-owner.json" },
  ])
    expect(() => parseDesktopOwnerDeliveryConfig(changed)).toThrow();
});

it("stop aborts the current pass and waits for its resources to settle", async () => {
  vi.useFakeTimers();
  const closed = deferred<void>();
  let activeSignal!: AbortSignal;
  const owner = startDesktopOwnerDelivery({
    config: parseDesktopOwnerDeliveryConfig(config),
    runPass: async (_document, signal) => {
      activeSignal = signal;
      await closed.promise;
      return "retry";
    },
    onError() {},
  });
  await vi.advanceTimersByTimeAsync(0);
  let stopped = false;
  const stop = owner.stop().then(() => {
    stopped = true;
  });
  expect(activeSignal.aborted).toBe(true);
  expect(stopped).toBe(false);
  closed.resolve();
  await stop;
  expect(stopped).toBe(true);
});

it("a deadline aborts the pass but keeps its slot and every stop until actual settlement", async () => {
  const entered = deferred<AbortSignal>(),
    settled = deferred<OwnerYDocDrainResult>();
  let passSettled = false;
  const runPass = vi.fn(async (_document, signal: AbortSignal) => {
    entered.resolve(signal);
    const result = await settled.promise;
    passSettled = true;
    return result;
  });
  const owner = startDesktopOwnerDelivery({
    config: { ...parseDesktopOwnerDeliveryConfig(config), attemptTimeoutMs: 10 },
    runPass,
    onError() {},
  });
  const signal = await entered.promise;
  await new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
  const stopped = vi.fn(() => {
    expect(passSettled).toBe(true);
  });
  const stops = Promise.all([owner.stop().then(stopped), owner.stop().then(stopped)]);
  void stops.catch(() => undefined);
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(signal.aborted).toBe(true);
    expect(passSettled).toBe(false);
    expect(stopped).not.toHaveBeenCalled();
    expect(runPass).toHaveBeenCalledTimes(1);
  } finally {
    settled.resolve("acknowledged");
  }
  await stops;
  expect(stopped).toHaveBeenCalledTimes(2);
  expect(runPass).toHaveBeenCalledTimes(1);
});
