import {
  RelayApiVersionError,
  RelayOriginDivergedError,
  RelayUnauthorizedError,
  RelayUnreachableError,
  RelayIdentityMissingError,
  RelayClaimRefusedError,
  type MaterializeRelayPullPage,
  type PullWorkspaceFromRelayResult,
  type RelayMaterializedPath,
} from "@dohc/workspace-contracts/relay";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRelaySyncEngine, type RelaySyncOperations } from "./relaySyncEngine";
import { type RelayLogChange } from "./relayLogWait";
import type { WorkspaceEngineCapture } from "./workspaceEngineCapture";

// The push/pull transport is injected; the capture is not over-mocked — its
// runRelaySync invokes the engine's real callback (the closure under test in
// relaySyncEngine.ts) and honors the commit-after-materialization contract,
// exactly like the real capture implementation.
const claimMock = vi.fn<() => Promise<void>>();
const pushMock = vi.fn<RelaySyncOperations["push"]>();
const pullMock =
  vi.fn<(materializePage: MaterializeRelayPullPage) => Promise<PullWorkspaceFromRelayResult>>();
const recoverMock = vi.fn<RelaySyncOperations["recoverOrigin"]>();

function mockOperations(): RelaySyncOperations {
  return {
    claim: claimMock,
    push: pushMock,
    pull: (runBatch) => runBatch(pullMock),
    recoverOrigin: recoverMock,
  };
}

function pullResult(
  overrides: Partial<PullWorkspaceFromRelayResult> = {},
): PullWorkspaceFromRelayResult {
  return {
    fetched: 0,
    applied: 0,
    skipped: 0,
    conflictsOpened: 0,
    fastForwardedPaths: [],
    nextCursor: 0,
    ...overrides,
    sharingDeclined: overrides.sharingDeclined ?? [],
  };
}

let chainHeld = 0;

function capture(): WorkspaceEngineCapture {
  return {
    // Mirrors the real capture: give the engine's pull closure a page
    // materializer. The relay operation commits each page after that callback
    // resolves.
    runRelaySync: vi.fn(
      async (task: (materializePage: () => Promise<void>) => Promise<unknown>) => {
        chainHeld += 1;
        try {
          return await task(async () => undefined);
        } finally {
          chainHeld -= 1;
        }
      },
    ),
    start: vi.fn(),
    observeFileEvents: vi.fn(),
    registerExpectedEngineEvents: vi.fn(() => () => {}),
    listVersions: vi.fn(),
    createVersion: vi.fn(),
    switchVersion: vi.fn(),
    compareVersions: vi.fn(),
    mergeVersionIntoMain: vi.fn(),
    listOpenConflicts: vi.fn(),
    countOpenConflicts: vi.fn(async () => 0),
    resolveConflict: vi.fn(),
    listMoments: vi.fn(),
    readMoment: vi.fn(),
    restoreFileToBeforeMoment: vi.fn(),
    fileObjectIdForPath: vi.fn(),
    beginFileRename: vi.fn(),
    flush: vi.fn(),
    stop: vi.fn(),
  } as unknown as WorkspaceEngineCapture;
}

// A capture whose relay tasks and local work share one serial chain, like the
// real capture's.
function serialCaptureFake() {
  let captureChain: Promise<unknown> = Promise.resolve();
  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = captureChain.then(task);
    captureChain = result.catch(() => undefined);
    return result;
  }
  const serialCapture = Object.assign(capture(), {
    runRelaySync: <T>(task: Parameters<WorkspaceEngineCapture["runRelaySync"]>[0]) =>
      enqueue(() => task(async () => undefined)) as Promise<T>,
  });
  return { serialCapture, enqueue };
}

// The relay's held reads, answered by the test one at a time. Like a fetch,
// a read ends when it is aborted, unless `ignoreAbort` says it does not.
function relayWaits(options: { ignoreAbort?: boolean } = {}) {
  const started: Array<{
    since: number;
    signal: AbortSignal;
    resolve: (changed: boolean) => void;
    reject: (error: unknown) => void;
  }> = [];
  return {
    wait: (since: number, signal: AbortSignal) =>
      new Promise<RelayLogChange>((resolve, reject) => {
        started.push({
          since,
          signal,
          resolve: (hasMore) => resolve({ hasMore, watched: false }),
          reject,
        });
        if (!options.ignoreAbort) signal.addEventListener("abort", () => reject(signal.reason));
      }),
    read: (index: number) => started[index]!,
    sinces: () => started.map((read) => read.since),
    current: () => started.at(-1),
    answer: (changed: boolean) => started.at(-1)!.resolve(changed),
    fail: (error: unknown) => started.at(-1)!.reject(error),
  };
}

function engine(input: {
  capture: WorkspaceEngineCapture;
  onChange?: () => void;
  syncSharedChannels?: () => Promise<boolean>;
  afterSuccessfulPull?: (pass: {
    recovered: boolean;
    applied: boolean;
    fastForwardedPaths: readonly RelayMaterializedPath[];
  }) => Promise<void>;
  afterPass?: (pass: { failed: boolean }) => Promise<boolean>;
  pagePulled?: (paths: readonly RelayMaterializedPath[]) => void;
  operations?: RelaySyncOperations;
  idlePullMs?: number;
  waitForChange?: (since: number, signal: AbortSignal) => Promise<RelayLogChange>;
}) {
  return createRelaySyncEngine({
    rootDir: "/tmp/workspace",
    relay: { baseUrl: "http://relay.test", token: "token" },
    capture: input.capture,
    onChange: input.onChange ?? vi.fn(),
    ...(input.syncSharedChannels ? { syncSharedChannels: input.syncSharedChannels } : {}),
    ...(input.afterSuccessfulPull ? { afterSuccessfulPull: input.afterSuccessfulPull } : {}),
    ...(input.afterPass ? { afterPass: input.afterPass } : {}),
    ...(input.pagePulled ? { pagePulled: input.pagePulled } : {}),
    ...(input.idlePullMs === undefined ? {} : { idlePullMs: input.idlePullMs }),
    ...(input.waitForChange === undefined ? {} : { waitForChange: input.waitForChange }),
    operations: input.operations ?? mockOperations(),
    debounceMs: 100,
    initialBackoffMs: 500,
    maxBackoffMs: 2000,
    nowMs: () => 12345,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  claimMock.mockReset().mockResolvedValue(undefined);
  pushMock.mockReset();
  pullMock.mockReset();
  recoverMock.mockReset();
  pushMock.mockImplementation(async () => ({
    pushed: 0,
    hasMore: false,
    originsPushed: [],
    ownerAdmissionPending: [],
    sharingDeclined: [],
  }));
  pullMock.mockImplementation(async () => pullResult());
  recoverMock.mockImplementation(async () => ({
    oldOriginId: "origin_old",
    newOriginId: "origin_new",
    sharedPrefixLength: 0,
    preservedOps: 0,
  }));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("relaySyncEngine", () => {
  it("names each pull page's paths once the page is on disk, even when writing it fails", async () => {
    const events: string[] = [];
    const page = (path: string): RelayMaterializedPath => ({
      versionId: "main",
      path,
      operation: "write",
      contentKind: "text",
    });
    const writing = Object.assign(capture(), {
      runRelaySync: <T>(task: Parameters<WorkspaceEngineCapture["runRelaySync"]>[0]) =>
        task(async (changed) => {
          events.push(`write ${changed.map((change) => change.path).join()}`);
          if (changed.some((change) => change.path === "broken.md")) throw new Error("disk full");
        }) as Promise<T>,
    });
    pullMock.mockImplementationOnce(async (materializePage) => {
      await materializePage([page("a.md")]);
      await materializePage([page("broken.md")]).catch(() => undefined);
      return pullResult();
    });
    const sync = engine({
      capture: writing,
      pagePulled: (paths) => events.push(`pulled ${paths.map((change) => change.path).join()}`),
    });
    await sync.start();
    sync.queueSync();
    await vi.advanceTimersByTimeAsync(100);
    expect(events).toEqual(["write a.md", "pulled a.md", "write broken.md", "pulled broken.md"]);
    await sync.stop();
  });

  it("opens documents and writes while a push waits on the relay, and pulls between drain passes", async () => {
    const events: string[] = [];
    const fake = serialCaptureFake();
    const enqueue = fake.enqueue;
    const serialCapture = Object.assign(fake.serialCapture, {
      openYDocSession: vi.fn(() =>
        enqueue(async () => {
          events.push("document opened");
          return {} as Awaited<ReturnType<WorkspaceEngineCapture["openYDocSession"]>>;
        }),
      ),
      writeAuthoredFile: vi.fn(() =>
        enqueue(async () => {
          events.push("authored write");
          return { resolvedAbsolutePath: "/tmp/workspace/note.md", materializeOutcome: undefined };
        }),
      ),
    });
    const sync = engine({ capture: serialCapture });
    await sync.start();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    pushMock.mockImplementationOnce(async () => {
      events.push("push 1");
      entered.resolve();
      await release.promise;
      return {
        pushed: 500,
        hasMore: true,
        originsPushed: [],
        ownerAdmissionPending: [],
        sharingDeclined: [],
      };
    });
    pushMock.mockImplementationOnce(async () => {
      events.push("push 2");
      return {
        pushed: 12,
        hasMore: false,
        originsPushed: [],
        ownerAdmissionPending: [],
        sharingDeclined: [],
      };
    });
    pullMock.mockImplementation(async () => {
      events.push("pull");
      return pullResult();
    });
    sync.queueSync();
    const pass = sync.retryNow({ countsAsAttempt: true });
    await entered.promise;
    void serialCapture.openYDocSession();
    void serialCapture.writeAuthoredFile();
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual(["push 1", "document opened", "authored write"]);
    release.resolve();
    await pass;
    expect(events).toEqual(["push 1", "document opened", "authored write", "pull"]);
    expect(sync.snapshot()).toMatchObject({
      syncing: false,
      pendingChangeCount: 1,
      syncFailure: null,
    });
    sync.queueSync();
    await vi.advanceTimersToNextTimerAsync();
    expect(events).toEqual([
      "push 1",
      "document opened",
      "authored write",
      "pull",
      "push 2",
      "pull",
    ]);
    expect(sync.snapshot()).toMatchObject({
      syncing: false,
      pendingChangeCount: 0,
      syncFailure: null,
    });
    await sync.stop();
  });

  it("keeps a failure until the continuation pass pulls successfully and resets backoff", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const afterSuccessfulPull = vi.fn();
    const sync = engine({ capture: capture(), afterSuccessfulPull });
    await sync.start();
    sync.queueSync();
    pushMock.mockRejectedValueOnce(new RelayUnreachableError());
    await vi.advanceTimersByTimeAsync(100);
    const failure = sync.snapshot().syncFailure;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    pushMock.mockResolvedValueOnce({
      pushed: 500,
      hasMore: true,
      originsPushed: [],
      ownerAdmissionPending: [],
      sharingDeclined: [],
    });
    pullMock.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return pullResult();
    });
    const retried = sync.retryNow({ countsAsAttempt: true });
    await entered.promise;
    expect(sync.snapshot()).toMatchObject({
      syncing: true,
      pendingChangeCount: 1,
      syncFailure: failure,
    });
    release.resolve();
    await retried;
    expect(sync.snapshot()).toMatchObject({
      syncing: false,
      pendingChangeCount: 1,
      syncFailure: null,
    });
    pushMock.mockRejectedValueOnce(new RelayUnreachableError());
    await vi.advanceTimersToNextTimerAsync();
    expect(sync.snapshot().syncFailure?.attempts).toBe(1);
    const pushes = pushMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(499);
    expect(pushMock).toHaveBeenCalledTimes(pushes);
    await vi.advanceTimersByTimeAsync(1);
    expect(pushMock).toHaveBeenCalledTimes(pushes + 1);
    expect(sync.snapshot()).toMatchObject({ pendingChangeCount: 0, syncFailure: null });
    expect(afterSuccessfulPull).toHaveBeenLastCalledWith(
      expect.objectContaining({ recovered: true }),
    );
    await sync.stop();
    errorSpy.mockRestore();
  });

  it("claims before the first push and shares it across concurrent passes and push retries", async () => {
    pushMock.mockRejectedValueOnce(new RelayIdentityMissingError());
    const claimed = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    claimMock.mockImplementation(async () => {
      entered.resolve();
      await claimed.promise;
    });
    const sync = engine({ capture: capture() });
    const started = sync.start();
    await Promise.race([
      entered.promise,
      started.then(() => {
        throw new Error("push skipped claim");
      }),
    ]);
    expect(sync.snapshot()).toMatchObject({ syncing: true, claimingIdentity: true });
    expect(pushMock).toHaveBeenCalledOnce();
    expect(pullMock).not.toHaveBeenCalled();
    const concurrent = sync.retryNow({ countsAsAttempt: true });
    pushMock.mockRejectedValueOnce(new Error("push interrupted"));
    const failed = expect(started).rejects.toThrow("push interrupted");
    claimed.resolve();
    await failed;
    await concurrent;
    await sync.retryNow({ countsAsAttempt: true });
    expect(claimMock).toHaveBeenCalledOnce();
    expect(pushMock).toHaveBeenCalledTimes(4);
    expect(sync.snapshot()).toMatchObject({ claimingIdentity: false, syncFailure: null });
    await sync.stop();
  });

  it("restores a persisted claim refusal on restart and claims again only on Try again", async () => {
    const message = "Another account already claimed this workspace.";
    pushMock.mockRejectedValueOnce(new RelayIdentityMissingError());
    claimMock.mockRejectedValueOnce(new RelayClaimRefusedError(message));
    const first = engine({ capture: capture() });
    await expect(first.start()).rejects.toThrow(message);
    await first.stop();

    pushMock.mockRejectedValueOnce(new RelayClaimRefusedError(message));
    const restarted = engine({ capture: capture() });
    await expect(restarted.start()).rejects.toThrow(message);
    expect(restarted.snapshot().syncFailure).toMatchObject({
      cause: "claim-refused",
      detail: message,
    });
    await restarted.retryNow({ countsAsAttempt: false });
    expect(claimMock).toHaveBeenCalledOnce();
    await restarted.retryNow({ countsAsAttempt: true });
    expect(claimMock).toHaveBeenCalledTimes(2);
    expect(restarted.snapshot().syncFailure).toBeNull();
    await restarted.stop();
  });

  // A RelayOriginDivergedError (restored/cloned
  // engine.db) is not a dead end — the pass recovers onto a fresh origin,
  // re-pushes, and completes normally instead of failing the pass.
  it("recovers and re-pushes when the origin diverged (restored/cloned engine.db)", async () => {
    const cap = capture();
    const held: number[] = [];
    pushMock
      .mockImplementationOnce(async () => {
        held.push(chainHeld);
        throw new RelayOriginDivergedError();
      })
      .mockImplementation(async () => {
        held.push(chainHeld);
        return {
          pushed: 1,
          hasMore: false,
          originsPushed: ["origin_new"],
          ownerAdmissionPending: [],
          sharingDeclined: [],
        };
      });
    const recover = recoverMock.getMockImplementation()!;
    recoverMock.mockImplementation(async () => {
      held.push(chainHeld);
      return await recover();
    });
    const sync = engine({ capture: cap });
    await sync.start();

    expect(recoverMock).toHaveBeenCalledTimes(1);
    expect(pushMock).toHaveBeenCalledTimes(2);
    expect(pullMock).toHaveBeenCalledTimes(1);
    // The pushes and the recovery waited on the relay off the capture chain.
    expect(held).toEqual([0, 0, 0]);
    expect(sync.snapshot().authExpired).toBe(false);
    expect(sync.snapshot().lastSyncedAtMs).toBe(12345);
  });

  it("backs off after failures, coalesces queued work, and resets on success", async () => {
    let fail = true;
    pullMock.mockImplementation(async () => {
      if (fail) throw new Error("network");
      return pullResult();
    });
    const cap = capture();
    const sync = engine({ capture: cap });
    sync.queueSync();
    await vi.advanceTimersByTimeAsync(100);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(1);

    sync.queueSync();
    sync.queueSync();
    await vi.advanceTimersByTimeAsync(499);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(1);
    fail = false;
    await vi.advanceTimersByTimeAsync(1);
    await vi.runAllTimersAsync();
    expect(cap.runRelaySync).toHaveBeenCalledTimes(2);
    expect(sync.snapshot().syncFailure).toBeNull();

    sync.queueSync();
    await vi.advanceTimersByTimeAsync(100);
    await vi.runAllTimersAsync();
    expect(cap.runRelaySync).toHaveBeenCalledTimes(3);
  });

  describe("draining what it recorded", () => {
    const more = {
      pushed: 500,
      hasMore: true,
      originsPushed: [],
      ownerAdmissionPending: [],
      sharingDeclined: [],
    };

    it("drains until a push leaves nothing behind, and refuses once sync stopped", async () => {
      const sync = engine({ capture: capture() });
      await sync.start();
      pushMock.mockClear();
      pushMock.mockResolvedValueOnce(more);
      await sync.drainRecorded();
      expect(pushMock).toHaveBeenCalledTimes(2);
      await sync.stop();
      await expect(sync.drainRecorded()).rejects.toThrow(
        "dohc could not send changes to your server because sync stopped for this workspace.",
      );
      expect(pushMock).toHaveBeenCalledTimes(2);
    });
  });

  it("re-reads open-conflict truth each pass so resolved conflicts clear the snapshot", async () => {
    const cap = capture();
    let openConflicts = 0;
    vi.mocked(cap.countOpenConflicts).mockImplementation(async () => openConflicts);
    pullMock
      .mockImplementationOnce(async () => {
        openConflicts = 2;
        return pullResult({ conflictsOpened: 2 });
      })
      .mockImplementation(async () => pullResult());
    const sync = createRelaySyncEngine({
      rootDir: "/tmp/workspace",
      relay: { baseUrl: "http://relay.test", token: "token" },
      operations: mockOperations(),
      capture: cap,
      onChange: vi.fn(),
      debounceMs: 100,
      nowMs: () => 12345,
    });
    await sync.start();
    expect(sync.snapshot().conflictCount).toBe(2);

    openConflicts = 0;
    sync.queueSync();
    await vi.advanceTimersByTimeAsync(100);
    await vi.runAllTimersAsync();
    expect(sync.snapshot().conflictCount).toBe(0);
  });

  // A joining machine must never append ops to the
  // relay before its first successful pull — pushing first could seed
  // boilerplate into the remote workspace or mint conflicts against it.
  it("join bootstrap pulls before any push and only pushes after the first successful pull", async () => {
    const sync = createRelaySyncEngine({
      rootDir: "/tmp/workspace",
      relay: { baseUrl: "http://relay.test", token: "token" },
      operations: mockOperations(),
      capture: capture(),
      onChange: vi.fn(),
      joinBootstrap: true,
      debounceMs: 100,
      nowMs: () => 12345,
    });
    await sync.start();
    expect(claimMock).not.toHaveBeenCalled();
    expect(pullMock).toHaveBeenCalledTimes(1);
    expect(pushMock).not.toHaveBeenCalled();

    await vi.runAllTimersAsync();
    expect(pushMock).toHaveBeenCalledTimes(1);
    expect(pullMock).toHaveBeenCalledTimes(2);
    expect(claimMock).not.toHaveBeenCalled();
    expect(pushMock.mock.invocationCallOrder[0]!).toBeGreaterThan(
      pullMock.mock.invocationCallOrder[0]!,
    );
  });

  it("stops as sign-in expired when the relay refuses a held read", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const waits = relayWaits();
    const onChange = vi.fn();
    const cap = capture();
    const sync = engine({ capture: cap, onChange, idlePullMs: 1000, waitForChange: waits.wait });
    await sync.start();
    await vi.advanceTimersByTimeAsync(0);
    onChange.mockClear();

    waits.fail(new RelayUnauthorizedError());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sync.snapshot().authExpired).toBe(true);
    expect(onChange).toHaveBeenCalledOnce();
    expect(waits.sinces()).toHaveLength(1);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(1);
    expect(errorSpy).not.toHaveBeenCalled();
    await sync.stop();
    errorSpy.mockRestore();
  });

  it.each(["push", "pull"] as const)(
    "stops syncing and names the side to update when the relay refuses this API version on %s",
    async (step) => {
      (step === "push" ? pushMock : pullMock).mockImplementation(async () => {
        throw new RelayApiVersionError("app");
      });
      const changes = vi.fn();
      const sync = engine({ capture: capture(), onChange: changes });
      await expect(sync.start()).rejects.toBeInstanceOf(RelayApiVersionError);
      expect(sync.snapshot().updateRequired).toBe("app");
      expect(sync.snapshot().syncFailure).toBeNull();
      expect(changes).toHaveBeenCalled();
      const calls = pushMock.mock.calls.length + pullMock.mock.calls.length;
      sync.queueSync();
      sync.queuePull();
      await sync.retryNow({ countsAsAttempt: true });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(pushMock.mock.calls.length + pullMock.mock.calls.length).toBe(calls);
      await sync.stop();
    },
  );
});

// The move guard's relay pass. It never cancels, moves or re-arms
// ordinary work, and once its move stops waiting it skips its pull.
describe("relaySyncEngine guard pass", () => {
  const pushed = (hasMore = false) => ({
    pushed: hasMore ? 500 : 0,
    hasMore,
    originsPushed: [],
    ownerAdmissionPending: [],
    sharingDeclined: [],
  });
  function heldPush() {
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    pushMock.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return pushed();
    });
    return { entered: entered.promise, release: () => release.resolve() };
  }

  it("sends nothing for a move that stopped waiting while its pass was queued, and keeps the write's debounce", async () => {
    const sync = engine({ capture: capture() });
    await sync.start();
    pushMock.mockClear();
    pullMock.mockClear();
    const held = heldPush();
    const ordinary = sync.retryNow({ countsAsAttempt: true });
    await held.entered;
    sync.queueSync();
    const controller = new AbortController();
    const guarded = sync.catchUp({ signal: controller.signal });
    controller.abort();
    held.release();
    await ordinary;
    await guarded;
    expect(pushMock).toHaveBeenCalledTimes(1);
    expect(pullMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(99);
    expect(pushMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(pushMock).toHaveBeenCalledTimes(2);
    expect(pullMock).toHaveBeenCalledTimes(2);
    await sync.stop();
  });
});
