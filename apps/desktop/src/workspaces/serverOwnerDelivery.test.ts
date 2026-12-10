import { afterEach, expect, it, vi } from "vitest";
import { readyOwnerDeliveryDocuments, startServerOwnerDelivery } from "./serverOwnerDelivery";
import { deferred } from "../testing/deferred";

const binding = {
  workspaceId: "workspace",
  mainVersionId: "main",
  objectId: "object",
  lineageClaimId: "a".repeat(64),
  currentPath: "docs/a.md",
  selectorPaths: ["docs"],
  restoreFenceGeneration: 1,
};
const document = { binding, relayDatabaseNamespace: "namespace" };
const ready = { path: "docs/a.md", status: "ready", document };
afterEach(() => vi.useRealTimers());

it("discovers only ready documents, including after restart, and drops revoked targets", () => {
  const response = {
    ok: true,
    documents: [
      ready,
      { path: "docs/b.md", status: "preparing" },
      { path: "docs/c.md", status: "paused" },
    ],
  };
  expect(readyOwnerDeliveryDocuments(response, "workspace")).toEqual([document]);
  expect(readyOwnerDeliveryDocuments(structuredClone(response), "workspace")).toEqual([document]);
  expect(
    readyOwnerDeliveryDocuments(
      { ok: true, documents: [{ ...ready, status: "unavailable" }] },
      "workspace",
    ),
  ).toEqual([]);
});

it("rejects foreign workspaces, versions, paths, duplicates and excessive target counts", () => {
  for (const row of [
    { ...ready, document: { ...document, binding: { ...binding, workspaceId: "foreign" } } },
    { ...ready, document: { ...document, binding: { ...binding, mainVersionId: "version" } } },
    { ...ready, path: "another.md" },
  ]) {
    expect(() =>
      readyOwnerDeliveryDocuments({ ok: true, documents: [row] }, "workspace"),
    ).toThrow();
  }
  expect(() =>
    readyOwnerDeliveryDocuments({ ok: true, documents: [ready, ready] }, "workspace"),
  ).toThrow();
  expect(() =>
    readyOwnerDeliveryDocuments({ ok: true, documents: Array(65).fill(ready) }, "workspace"),
  ).toThrow();
});

it("rotates one bounded workspace and document pass, and forgets removed workspaces", async () => {
  vi.useFakeTimers();
  let ids = ["one", "two"];
  const runPass = vi.fn().mockResolvedValue({ documentCount: 2, acknowledged: false });
  const owner = startServerOwnerDelivery({
    workspaceIds: () => ids,
    attemptTimeoutMs: 5000,
    retryDelayMs: 100,
    runPass,
    onError: vi.fn(),
  });
  await vi.advanceTimersByTimeAsync(300);
  expect(runPass.mock.calls.slice(0, 4).map(([id, index]) => [id, index])).toEqual([
    ["one", 0],
    ["two", 0],
    ["one", 1],
    ["two", 1],
  ]);
  ids = ["one"];
  await vi.advanceTimersByTimeAsync(100);
  ids = ["two"];
  const before = runPass.mock.calls.length;
  await vi.advanceTimersByTimeAsync(100);
  expect(runPass.mock.calls[before]!.slice(0, 2)).toEqual(["two", 0]);
  await owner.stop();
});

it("aborts and awaits an active pass before stopping, without starting another", async () => {
  vi.useFakeTimers();
  const pending = deferred<{ documentCount: number; acknowledged: boolean }>();
  let signal!: AbortSignal;
  const runPass = vi.fn((_id, _index, value: AbortSignal) => {
    signal = value;
    return pending.promise;
  });
  const owner = startServerOwnerDelivery({
    workspaceIds: () => ["workspace"],
    attemptTimeoutMs: 5000,
    retryDelayMs: 100,
    runPass,
    onError: vi.fn(),
  });
  await vi.advanceTimersByTimeAsync(0);
  let stopped = false;
  const stopping = owner.stop().then(() => {
    stopped = true;
  });
  expect(signal.aborted).toBe(true);
  expect(stopped).toBe(false);
  pending.resolve({ documentCount: 1, acknowledged: true });
  await stopping;
  await vi.advanceTimersByTimeAsync(1000);
  expect(runPass).toHaveBeenCalledTimes(1);
});

it("prioritizes an explicit retry without canceling an active pass", async () => {
  vi.useFakeTimers();
  const pending = deferred<{ documentCount: number; acknowledged: boolean }>();
  const runPass = vi
    .fn()
    .mockImplementationOnce(() => pending.promise)
    .mockResolvedValue({ documentCount: 1, acknowledged: false });
  const owner = startServerOwnerDelivery({
    workspaceIds: () => ["one", "two"],
    attemptTimeoutMs: 5000,
    retryDelayMs: 1000,
    runPass,
    onError: vi.fn(),
  });
  await vi.advanceTimersByTimeAsync(0);
  owner.retry("two");
  expect(runPass.mock.calls[0]![2].aborted).toBe(false);
  pending.resolve({ documentCount: 1, acknowledged: false });
  await vi.advanceTimersByTimeAsync(1);
  expect(runPass.mock.calls[1]![0]).toBe("two");
  owner.retry("one");
  await vi.advanceTimersByTimeAsync(1);
  expect(runPass.mock.calls[2]![0]).toBe("one");
  await owner.stop();
});

type Pass = { documentCount: number; acknowledged: boolean };

it("runs a targeted turn only between ordinary passes, and answers it", async () => {
  vi.useFakeTimers();
  const ordinary = deferred<Pass>();
  const events: string[] = [];
  const runPass = vi
    .fn()
    .mockImplementationOnce(async () => {
      events.push("ordinary start");
      const result = await ordinary.promise;
      events.push("ordinary end");
      return result;
    })
    .mockResolvedValue({ documentCount: 1, acknowledged: false });
  const targeted = deferred<boolean>();
  const runTargetedPass = vi.fn(async (_id: string, objectIds: readonly string[]) => {
    events.push(`targeted ${objectIds.join()}`);
    return targeted.promise;
  });
  const owner = startServerOwnerDelivery({
    workspaceIds: () => ["one"],
    attemptTimeoutMs: 5000,
    retryDelayMs: 1000,
    runPass,
    runTargetedPass,
    onError: vi.fn(),
  });
  await vi.advanceTimersByTimeAsync(0);
  const answer = owner.catchUp("one", ["a", "b"], new AbortController().signal);
  await vi.advanceTimersByTimeAsync(0);
  expect(runTargetedPass).not.toHaveBeenCalled();
  ordinary.resolve({ documentCount: 1, acknowledged: false });
  await vi.advanceTimersByTimeAsync(0);
  expect(events).toEqual(["ordinary start", "ordinary end", "targeted a,b"]);
  await vi.advanceTimersByTimeAsync(5000);
  expect(runPass).toHaveBeenCalledTimes(1);
  targeted.resolve(true);
  await expect(answer).resolves.toBe(true);
  await vi.advanceTimersByTimeAsync(1000);
  expect(runPass).toHaveBeenCalledTimes(2);
  await owner.stop();
});

it("answers false for a targeted pass that throws, and for requests still waiting or running at stop", async () => {
  vi.useFakeTimers();
  const runPass = vi.fn().mockResolvedValue({ documentCount: 1, acknowledged: false });
  const runTargetedPass = vi
    .fn()
    .mockRejectedValueOnce(new Error("socket closed"))
    .mockImplementation(
      (_id: string, _ids: readonly string[], signal: AbortSignal) =>
        new Promise<boolean>((resolve) =>
          signal.addEventListener("abort", () => resolve(true), { once: true }),
        ),
    );
  const onError = vi.fn();
  const owner = startServerOwnerDelivery({
    workspaceIds: () => ["one"],
    attemptTimeoutMs: 5000,
    retryDelayMs: 1000,
    runPass,
    runTargetedPass,
    onError,
  });
  await vi.advanceTimersByTimeAsync(0);
  const failed = owner.catchUp("one", ["a"], new AbortController().signal);
  await vi.advanceTimersByTimeAsync(0);
  await expect(failed).resolves.toBe(false);
  expect(onError).not.toHaveBeenCalled();
  const running = owner.catchUp("one", ["a"], new AbortController().signal);
  await vi.advanceTimersByTimeAsync(0);
  expect(runTargetedPass).toHaveBeenCalledTimes(2);
  const waiting = owner.catchUp("one", ["b"], new AbortController().signal);
  await owner.stop();
  // A pass that only answers once stop aborts it still counts as unanswered.
  await expect(running).resolves.toBe(false);
  await expect(waiting).resolves.toBe(false);
  expect(runTargetedPass).toHaveBeenCalledTimes(2);
});

it("answers a wait for a pass only once a pass for that workspace that started after it ends", async () => {
  vi.useFakeTimers();
  const running = deferred<{ documentCount: number; acknowledged: boolean }>();
  const next = deferred<{ documentCount: number; acknowledged: boolean }>();
  const runPass = vi
    .fn()
    .mockImplementationOnce(() => running.promise)
    .mockImplementationOnce(() => next.promise)
    .mockResolvedValue({ documentCount: 1, acknowledged: false });
  const owner = startServerOwnerDelivery({
    workspaceIds: () => ["one"],
    attemptTimeoutMs: 5000,
    retryDelayMs: 1000,
    runPass,
    onError: vi.fn(),
  });
  await vi.advanceTimersByTimeAsync(0);
  let answered = false;
  void owner.passed("one", new AbortController().signal).then(() => {
    answered = true;
  });
  running.resolve({ documentCount: 1, acknowledged: false });
  await vi.advanceTimersByTimeAsync(1);
  expect(runPass).toHaveBeenCalledTimes(2);
  expect(answered).toBe(false);
  next.resolve({ documentCount: 1, acknowledged: false });
  await vi.advanceTimersByTimeAsync(0);
  expect(answered).toBe(true);
  await expect(owner.passed("gone", new AbortController().signal)).resolves.toBeUndefined();
  await owner.stop();
});
