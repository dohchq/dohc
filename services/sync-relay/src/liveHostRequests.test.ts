import { afterEach, expect, it, vi } from "vitest";
import { type EngineClient } from "@dohc/workspace-engine-client/daemon";
import { HeldReadBusyError, heldReadLane, queueLiveHostRequests } from "./liveHostRequests.js";
import { stopRelayMainThreadTiming } from "./relayMainThreadTiming.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  return {
    promise: new Promise<T>((done) => {
      resolve = done;
    }),
    resolve: (value: T) => resolve(value),
  };
}
const request = (id: number) => ({
  id,
  method: "liveApplication.settle",
  params: {},
  workspace: "workspace",
  registrationId: 7,
  deadlineMs: 1000,
});
const position = { eventCount: 0, journalCursor: 0, evidenceDigest: "a".repeat(64) };
function fixture(maxPending = 4, maxRetainedInputBytes = 1_000_000) {
  const lifetime = new AbortController();
  const invoke = vi.fn(
    async (
      _input: { id: number },
      _signal?: AbortSignal,
      _onProgress?: () => void,
    ): Promise<unknown> => ({ result: {} }),
  );
  const native = {
    sendRequest: invoke,
    sendLiveOwnerAdoption: (
      input: { id: number },
      _cut: unknown,
      _bounds: unknown,
      signal?: AbortSignal,
    ) => invoke(input, signal),
    readNextLiveApplied: (
      input: { id: number },
      _position: unknown,
      _limit: number,
      signal?: AbortSignal,
    ) => invoke(input, signal),
    readLiveApplicationAck(input: { id: number }, _identity: unknown, signal?: AbortSignal) {
      return this.sendRequest(input, signal);
    },
  };
  const retire = vi.fn(() => lifetime.abort(new Error("retired")));
  const client = queueLiveHostRequests(native as unknown as EngineClient, {
    maxPendingReads: maxPending,
    maxPendingWrites: maxPending,
    maxRetainedInputBytes,
    deadlineMs: 1000,
    signal: lifetime.signal,
    retire,
  });
  return { client, invoke, lifetime };
}
afterEach(() => {
  stopRelayMainThreadTiming();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("expires a queued wait without cancelling another caller's active request", async () => {
  vi.useFakeTimers();
  const f = fixture(),
    release = deferred<unknown>();
  f.invoke.mockImplementationOnce(() => release.promise);
  const active = f.client.sendRequest(request(1));
  const pending = expect(f.client.readNextLiveApplied(request(2), position, 100)).rejects.toThrow(
    "queue deadline",
  );
  await vi.advanceTimersByTimeAsync(1000);
  await pending;
  expect(f.invoke).toHaveBeenCalledTimes(1);
  expect(f.lifetime.signal.aborted).toBe(false);
  release.resolve({ result: {} });
  await active;
  f.lifetime.abort();
});

const adoptionCut = (baselineBytes: Uint8Array) => ({
  relayDatabaseNamespace: "namespace",
  adoptionId: "adoption",
  sourceMomentId: "source",
  sourceDigest: "a".repeat(64),
  sourceByteLength: 0,
  baselineMomentRelaySequence: 1,
  baselineRegisteredAtMs: 0,
  expectedLocalSequence: 0,
  terminalReceipt: null,
  retainedPrefix: null,
  baselineBytes,
  events: [],
});

it("refuses an oversized backing allocation before native and leaves no partial reservation", async () => {
  const f = fixture(4, 10_000),
    cut = adoptionCut(new Uint8Array(20_000).subarray(0, 1));
  await expect(
    f.client.sendLiveOwnerAdoption({ ...request(1), sessionId: "owner" }, cut, {
      maxBytes: 1000,
      maxEvents: 1,
    }),
  ).rejects.toThrow("retained input capacity");
  expect(f.invoke).not.toHaveBeenCalled();
  await f.client.sendRequest(request(2));
  expect(f.invoke).toHaveBeenCalledOnce();
  f.lifetime.abort();
});

function heldLane() {
  const lifetime = new AbortController();
  const read = heldReadLane({
    maxRunning: 1,
    maxQueued: 1,
    maxWaiters: 2,
    deadlineMs: 1000,
    signal: lifetime.signal,
  });
  // Engine work that answers once `answer` settles, and ends at once when its signal aborts, as the native client does.
  const work = (answer: Promise<unknown>) => (signal: AbortSignal) =>
    new Promise<unknown>((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      void answer.then(resolve);
    });
  return { read, lifetime, work };
}

it("refuses a different held read for a workspace that has one, and lets an identical one join it", async () => {
  const l = heldLane(),
    answer = deferred<unknown>(),
    work = vi.fn(l.work(answer.promise));
  const first = l.read("workspace", "read", undefined, work),
    joined = l.read("workspace", "read", undefined, work);
  await expect(l.read("workspace", "another read", undefined, work)).rejects.toBeInstanceOf(
    HeldReadBusyError,
  );
  await expect(
    l.read("workspace", "read", undefined, work),
    "waiters are bounded",
  ).rejects.toBeInstanceOf(HeldReadBusyError);
  answer.resolve("answer");
  await expect(Promise.all([first, joined])).resolves.toEqual(["answer", "answer"]);
  expect(work).toHaveBeenCalledOnce();
  l.lifetime.abort();
});
