import { afterEach, expect, it, vi } from "vitest";
import { RelayLimitReachedError } from "./engineRelayClient";
import { createRelaySyncEngine } from "./relaySyncEngine";
import type { WorkspaceEngineCapture } from "./workspaceEngineCapture";
import type {
  PullWorkspaceFromRelayResult,
  PushWorkspaceToRelayResult,
} from "@dohc/workspace-contracts/relay";
import type { RelayLogChange } from "./relayLogWait";
import { RelayUnauthorizedError, RelayClaimRefusedError } from "@dohc/workspace-contracts/relay";

afterEach(() => vi.useRealTimers());

function fixture(joinBootstrap = false) {
  const listeners = new Set<(path: string) => void>();
  let answer!: (value: { hasMore: boolean; watched: boolean }) => void;
  let fail!: (error: unknown) => void;
  const push = vi.fn(async (): Promise<PushWorkspaceToRelayResult> => ({
    pushed: 1,
    hasMore: false,
    originsPushed: [],
    sharingDeclined: [],
    ownerAdmissionPending: [],
  }));
  const pull = vi.fn(async (): Promise<PullWorkspaceFromRelayResult> => ({
    fetched: 0,
    applied: 0,
    skipped: 0,
    conflictsOpened: 0,
    refetched: false,
    fastForwardedPaths: [],
    nextCursor: 0,
    sharingDeclined: [],
  }));
  const onChange = vi.fn(),
    shared = vi.fn(async () => false),
    afterPull = vi.fn(async () => {}),
    claim = vi.fn(async () => {});
  const capture = {
    runRelaySync: async (task: (materialize: () => Promise<void>) => Promise<unknown>) =>
      task(async () => {}),
    countOpenConflicts: async () => 0,
    onDurableLocalChange: (handler: (path: string) => void) => {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
  } as unknown as WorkspaceEngineCapture;
  const sync = createRelaySyncEngine({
    rootDir: "test",
    relay: { baseUrl: "http://relay.test", token: "token" },
    capture,
    operations: {
      push,
      pull,
      claim,
      recoverOrigin: vi.fn(),
      sendLargeFiles: async () => ({ accepted: false }),
    },
    onChange,
    syncSharedChannels: shared,
    afterSuccessfulPull: afterPull,
    joinBootstrap,
    waitForChange: (_since, signal) =>
      new Promise((resolve, reject) => {
        answer = resolve;
        fail = reject;
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
  });
  return {
    sync,
    capture,
    push,
    pull,
    claim,
    onChange,
    shared,
    afterPull,
    listeners,
    answer: (watched: boolean, hasMore = false) => answer({ hasMore, watched }),
    fail: (error: unknown) => fail(error),
    edit: (path = "a.md") => {
      for (const handler of listeners) handler(path);
    },
  };
}

it("does not start a watched window for work already covered by an ordinary pass", async () => {
  vi.useFakeTimers();
  const f = fixture();
  await f.sync.start();
  await vi.advanceTimersByTimeAsync(0);
  f.answer(true);
  await vi.advanceTimersByTimeAsync(0);
  f.edit();
  await f.sync.retryNow({ countsAsAttempt: true });
  await vi.advanceTimersByTimeAsync(0);
  const calls = f.push.mock.calls.length;
  await vi.advanceTimersByTimeAsync(10);
  f.edit();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.push).toHaveBeenCalledTimes(calls + 1);
  await f.sync.stop();
});

it("keeps pushing a watched edit while its file is on its way", async () => {
  vi.useFakeTimers();
  const f = fixture();
  await f.sync.start();
  await vi.advanceTimersByTimeAsync(0);
  f.answer(true);
  await vi.advanceTimersByTimeAsync(0);
  f.push.mockClear();
  const sending: PushWorkspaceToRelayResult = {
    pushed: 0,
    hasMore: true,
    originsPushed: [],
    sharingDeclined: [],
    ownerAdmissionPending: [],
    fileSending: true,
  };
  f.push.mockResolvedValueOnce(sending).mockResolvedValueOnce(sending);
  f.edit();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(f.push).toHaveBeenCalledTimes(3);
  expect(f.sync.snapshot()).toMatchObject({ pendingChangeCount: 0, syncFailure: null });
  await f.sync.stop();
});

it("counts a watched edit as not sent when the server refuses it at a limit", async () => {
  vi.useFakeTimers();
  const f = fixture();
  await f.sync.start();
  await vi.advanceTimersByTimeAsync(0);
  f.answer(true);
  await vi.advanceTimersByTimeAsync(0);
  f.push.mockRejectedValueOnce(new RelayLimitReachedError());
  f.edit();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(f.sync.snapshot()).toMatchObject({
    pendingChangeCount: 1,
    syncFailure: { cause: "limit-reached" },
  });
  await f.sync.retryNow({ countsAsAttempt: true });
  expect(f.sync.snapshot()).toMatchObject({ pendingChangeCount: 0, syncFailure: null });
  await f.sync.stop();
});

it("pushes the first watched edit at once and steady ones each second, without pulling or announcing a change", async () => {
  vi.useFakeTimers();
  const f = fixture();
  await f.sync.start();
  await vi.advanceTimersByTimeAsync(0);
  f.answer(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(f.listeners.size).toBe(1);
  f.push.mockClear();
  f.pull.mockClear();
  f.onChange.mockClear();
  f.shared.mockClear();
  f.afterPull.mockClear();
  const starts: number[] = [];
  f.push.mockImplementation(async () => {
    starts.push(Date.now());
    return {
      pushed: 1,
      hasMore: false,
      originsPushed: [],
      sharingDeclined: [],
      ownerAdmissionPending: [],
    };
  });
  const edits: number[] = [];
  for (let t = 0; t < 3000; t += 100) {
    edits.push(Date.now());
    f.edit();
    await vi.advanceTimersByTimeAsync(100);
  }
  await vi.advanceTimersByTimeAsync(1000);
  expect(starts[0]).toBe(edits[0]);
  for (const edit of edits)
    expect(starts.find((start) => start >= edit)! - edit).toBeLessThanOrEqual(1000);
  expect(starts.length).toBeLessThanOrEqual(4);
  expect(f.pull).not.toHaveBeenCalled();
  expect(f.onChange).not.toHaveBeenCalled();
  expect(f.shared).not.toHaveBeenCalled();
  expect(f.afterPull).not.toHaveBeenCalled();
  expect(f.sync.snapshot().pendingChangeCount).toBe(0);
  await f.sync.stop();
  expect(f.listeners.size).toBe(0);
});

it("expires the watch on a held-read failure and detaches on expired sign-in", async () => {
  vi.useFakeTimers();
  const f = fixture();
  await f.sync.start();
  await vi.advanceTimersByTimeAsync(0);
  f.answer(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(f.listeners.size).toBe(1);
  expect(f.sync.snapshot().anotherListens).toBe(true);
  f.fail(new Error("capacity"));
  await vi.advanceTimersByTimeAsync(0);
  expect(f.listeners.size).toBe(0);
  expect(f.sync.snapshot()).not.toHaveProperty("anotherListens");
  await vi.advanceTimersByTimeAsync(5000);
  f.answer(true);
  await vi.advanceTimersByTimeAsync(0);
  f.fail(new RelayUnauthorizedError());
  await vi.advanceTimersByTimeAsync(0);
  const calls = f.push.mock.calls.length;
  f.edit();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(f.push).toHaveBeenCalledTimes(calls);
  expect(f.listeners.size).toBe(0);
  expect(f.sync.snapshot().authExpired).toBe(true);
  await f.sync.stop();
});

it("never pushes before join bootstrap succeeds, and suppresses watched work after a refused claim", async () => {
  vi.useFakeTimers();
  const f = fixture(true);
  f.pull.mockRejectedValueOnce(new Error("bootstrap unavailable"));
  await expect(f.sync.start()).rejects.toThrow();
  f.sync.queueWatchedUpload();
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.push).not.toHaveBeenCalled();
  await f.sync.stop();
  const refused = fixture();
  await refused.sync.start();
  await vi.advanceTimersByTimeAsync(0);
  refused.answer(true);
  await vi.advanceTimersByTimeAsync(0);
  refused.push.mockRejectedValueOnce(new RelayClaimRefusedError("refused"));
  refused.edit();
  await vi.advanceTimersByTimeAsync(0);
  const calls = refused.push.mock.calls.length;
  refused.edit();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(refused.push).toHaveBeenCalledTimes(calls);
  await refused.sync.stop();
});

// A relay log that answers held reads the way the relay does: past `since`, more
// rows than the reader's `known`, echoing the count it applied. `counts: false`
// is a relay that predates `known`. Its answers reach the desktop `replyMs` late.
function countingRelay(options: { counts?: boolean; replyMs?: number } = {}) {
  const counts = options.counts ?? true;
  let head = 0,
    watched = false,
    reported = false;
  const waiters = new Set<() => boolean>();
  const wake = () => {
    for (const check of [...waiters]) check();
  };
  const wait = vi.fn(
    (since: number, signal: AbortSignal, known?: number, holdMs?: number) =>
      new Promise<RelayLogChange>((resolve, reject) => {
        const applied = counts && known !== undefined && known <= 1024 ? known : undefined;
        const check = () => {
          const hasMore = head - since > (applied ?? 0);
          if (!hasMore && watched === reported && holdMs !== 0) return false;
          waiters.delete(check);
          reported = watched;
          const answer = { hasMore, watched, ...(applied === undefined ? {} : { known: applied }) };
          if (options.replyMs) setTimeout(() => resolve(answer), options.replyMs);
          else resolve(answer);
          return true;
        };
        if (check()) return;
        waiters.add(check);
        signal.addEventListener(
          "abort",
          () => {
            waiters.delete(check);
            reject(signal.reason);
          },
          { once: true },
        );
      }),
  );
  return {
    wait,
    get head() {
      return head;
    },
    append: (rows: number) => {
      head += rows;
      wake();
    },
    watch: () => {
      watched = true;
      wake();
    },
  };
}

function countingFixture(relay: ReturnType<typeof countingRelay>, pushMs = 0) {
  const listeners = new Set<(path: string) => void>();
  const pushed = (rows: number) => ({
    pushed: rows,
    hasMore: false,
    originsPushed: [],
    sharingDeclined: [],
    ownerAdmissionPending: [],
  });
  // Each upload lands one row; the relay wakes the held read before the response arrives.
  const push = vi.fn(async (): Promise<PushWorkspaceToRelayResult> => {
    relay.append(1);
    await (pushMs ? new Promise((resolve) => setTimeout(resolve, pushMs)) : Promise.resolve());
    return pushed(1);
  });
  const pull = vi.fn(async (): Promise<PullWorkspaceFromRelayResult> => ({
    fetched: 0,
    applied: 0,
    skipped: 0,
    conflictsOpened: 0,
    refetched: false,
    fastForwardedPaths: [],
    nextCursor: relay.head,
    sharingDeclined: [],
  }));
  const capture = {
    runRelaySync: async (task: (materialize: () => Promise<void>) => Promise<unknown>) =>
      task(async () => {}),
    countOpenConflicts: async () => 0,
    onDurableLocalChange: (handler: (path: string) => void) => {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
  } as unknown as WorkspaceEngineCapture;
  const sync = createRelaySyncEngine({
    rootDir: "counting",
    relay: { baseUrl: "http://relay.test", token: "token" },
    capture,
    operations: {
      push,
      pull,
      claim: vi.fn(async () => {}),
      recoverOrigin: vi.fn(),
      sendLargeFiles: async () => ({ accepted: false }),
    },
    onChange: vi.fn(),
    waitForChange: relay.wait,
  });
  return {
    sync,
    push,
    pull,
    pushed,
    edit: () => {
      for (const handler of listeners) handler("a.md");
    },
  };
}

async function typeFor(f: ReturnType<typeof countingFixture>, ms: number) {
  for (let t = 0; t < ms; t += 100) {
    f.edit();
    await vi.advanceTimersByTimeAsync(100);
  }
}

async function startWatched(relay: ReturnType<typeof countingRelay>, pushMs = 0) {
  vi.useFakeTimers();
  const f = countingFixture(relay, pushMs);
  const started = f.sync.start();
  await vi.advanceTimersByTimeAsync(pushMs);
  await started;
  relay.watch();
  await vi.advanceTimersByTimeAsync(100);
  f.pull.mockClear();
  f.push.mockClear();
  return f;
}

it("pulls once for an upload whose response was lost, and still sees another device's row", async () => {
  const relay = countingRelay(),
    f = await startWatched(relay);
  await typeFor(f, 5_000);
  // The row landed, but the push learned of none: a retried request found it already there.
  f.push.mockImplementationOnce(async () => {
    relay.append(1);
    await Promise.resolve();
    return f.pushed(0);
  });
  await typeFor(f, 2_000);
  expect(f.pull).toHaveBeenCalledTimes(1);
  await typeFor(f, 10_000);
  expect(f.pull).toHaveBeenCalledTimes(1);
  relay.append(1);
  await typeFor(f, 1_500);
  expect(f.pull).toHaveBeenCalledTimes(2);
  await f.sync.stop();
});
