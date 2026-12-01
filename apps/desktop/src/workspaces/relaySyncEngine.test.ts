import {
  RelayApiVersionError,
  RelayOriginDivergedError,
  RelayUnauthorizedError,
  RelayUnreachableError,
  RelayWorkspaceUnavailableError,
  RelayIdentityMissingError,
  RelayClaimRefusedError,
  type MaterializeRelayPullPage,
  type PullWorkspaceFromRelayResult,
  type RelayMaterializedPath,
} from "@dohc/workspace-contracts/relay";
import { EngineWorkspaceShuttingDownError } from "@dohc/workspace-engine-client/daemon";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RelayBusyError } from "./engineRelayClient";
import { createRelaySyncEngine, type RelaySyncOperations } from "./relaySyncEngine";
import { type RelayLogChange, createRelayLogWait } from "./relayLogWait";
import { relayApiFetch } from "./sharedChannels";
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

  it("admits capture, document opens, and History while a fetch waits", async () => {
    const { serialCapture, enqueue } = serialCaptureFake();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const events: string[] = [];
    const operations: RelaySyncOperations = {
      ...mockOperations(),
      pull: async (runBatch) => {
        entered.resolve();
        await release.promise;
        return runBatch(async (materialize) => {
          events.push("apply");
          await materialize([]);
          events.push("commit");
          return pullResult();
        });
      },
    };
    const sync = engine({ capture: serialCapture, operations });
    const syncing = sync.start();
    await entered.promise;
    try {
      await Promise.all(
        ["capture write", "document open", "History"].map((action) =>
          enqueue(async () => {
            events.push(action);
          }),
        ),
      );
      expect(events).toEqual(["capture write", "document open", "History"]);
      expect(chainHeld).toBe(0);
    } finally {
      release.resolve();
      await syncing;
      await sync.stop();
    }
    expect(events).toEqual(["capture write", "document open", "History", "apply", "commit"]);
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

  it("sends an edit captured while a push waits on the relay in the next pass", async () => {
    // The engine's outbox: a push sends what was captured when it started,
    // and the relay's answer acknowledges only that.
    const outbox = ["a"];
    const sent: string[][] = [];
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    pushMock.mockImplementation(async () => {
      const selected = [...outbox];
      if (sent.length === 0) {
        entered.resolve();
        await release.promise;
      }
      sent.push(selected);
      outbox.splice(0, selected.length);
      return {
        pushed: selected.length,
        hasMore: false,
        originsPushed: [],
        ownerAdmissionPending: [],
        sharingDeclined: [],
      };
    });
    const { serialCapture, enqueue } = serialCaptureFake();
    const sync = engine({ capture: serialCapture });
    const first = sync.start();
    await entered.promise;
    let captured = false;
    // As the workspace does, a finished capture queues a pass.
    void enqueue(async () => {
      outbox.push("b");
      captured = true;
    }).then(() => sync.queueSync());
    await vi.advanceTimersByTimeAsync(0);
    expect(captured).toBe(true);
    expect(sent).toEqual([]);
    release.resolve();
    await first;
    expect(sent).toEqual([["a"]]);
    expect(outbox).toEqual(["b"]);
    expect(sync.snapshot().pendingChangeCount).toBe(1);
    await vi.advanceTimersToNextTimerAsync();
    expect(sent).toEqual([["a"], ["b"]]);
    expect(outbox).toEqual([]);
    expect(sync.snapshot()).toMatchObject({
      syncing: false,
      pendingChangeCount: 0,
      syncFailure: null,
    });
    await sync.stop();
  });

  it("tells its owner how each pass ended while it still syncs, and announces what that answer changed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const onChange = vi.fn();
    let changed = false;
    const ended: Array<{ failed: boolean; syncing: boolean }> = [];
    const afterPass = vi.fn(async ({ failed }: { failed: boolean }) => {
      ended.push({ failed, syncing: sync.snapshot().syncing });
      return changed;
    });
    const sync = engine({ capture: capture(), onChange, afterPass });
    await sync.start();
    onChange.mockClear();
    sync.queuePull();
    await vi.runAllTimersAsync();
    expect(onChange).not.toHaveBeenCalled();
    changed = true;
    sync.queuePull();
    await vi.runAllTimersAsync();
    expect(onChange).toHaveBeenCalledOnce();
    expect(sync.snapshot().syncing).toBe(false);
    afterPass.mockRejectedValueOnce(new Error("daemon busy"));
    await sync.retryNow({ countsAsAttempt: true });
    expect(sync.snapshot()).toMatchObject({ syncing: false, syncFailure: null });
    pullMock.mockRejectedValueOnce(new RelayUnreachableError());
    await sync.retryNow({ countsAsAttempt: true });
    expect(ended).toEqual([
      { failed: false, syncing: true },
      { failed: false, syncing: true },
      { failed: false, syncing: true },
      { failed: true, syncing: true },
    ]);
    expect(afterPass).toHaveBeenCalledTimes(5);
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

  it("preserves failure history when a bounded push succeeds but its pull fails", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const sync = engine({ capture: capture() });
    await sync.start();
    sync.queueSync();
    pushMock.mockRejectedValueOnce(new RelayUnreachableError());
    await vi.advanceTimersByTimeAsync(100);
    const failure = sync.snapshot().syncFailure;
    pushMock.mockResolvedValueOnce({
      pushed: 500,
      hasMore: true,
      originsPushed: [],
      ownerAdmissionPending: [],
      sharingDeclined: [],
    });
    pullMock.mockRejectedValueOnce(new RelayUnreachableError());
    await sync.retryNow({ countsAsAttempt: true });
    expect(sync.snapshot()).toMatchObject({
      pendingChangeCount: 1,
      syncFailure: { sinceMs: failure!.sinceMs, attempts: 2 },
    });
    await sync.stop();
    await vi.runAllTimersAsync();
    expect(pushMock).toHaveBeenCalledTimes(3);
    errorSpy.mockRestore();
  });

  it("claims again when an established engine reports a pending identity", async () => {
    const sync = engine({ capture: capture() });
    await sync.start();
    pushMock.mockRejectedValueOnce(new RelayIdentityMissingError());
    await sync.retryNow({ countsAsAttempt: true });
    expect(claimMock).toHaveBeenCalledOnce();
    expect(sync.snapshot().syncFailure).toBeNull();
    pushMock.mockRejectedValueOnce(new RelayIdentityMissingError());
    await sync.retryNow({ countsAsAttempt: true });
    expect(claimMock).toHaveBeenCalledTimes(2);
    expect(sync.snapshot().syncFailure).toBeNull();
    await sync.stop();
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

  it("retries a network failure during claim before allowing a push", async () => {
    pushMock
      .mockRejectedValueOnce(new RelayIdentityMissingError())
      .mockRejectedValueOnce(new RelayIdentityMissingError());
    claimMock.mockRejectedValueOnce(new RelayUnreachableError());
    const sync = engine({ capture: capture() });
    await expect(sync.start()).rejects.toThrow("could not reach");
    expect(pushMock).toHaveBeenCalledOnce();
    expect(sync.snapshot().syncFailure?.cause).toBe("server-unreachable");
    await vi.advanceTimersByTimeAsync(500);
    expect(claimMock).toHaveBeenCalledTimes(2);
    expect(pushMock).toHaveBeenCalledTimes(3);
    expect(sync.snapshot().syncFailure).toBeNull();
    await sync.stop();
  });

  it("retries a local claim failure without calling it an account refusal", async () => {
    pushMock
      .mockRejectedValueOnce(new RelayIdentityMissingError())
      .mockRejectedValueOnce(new RelayIdentityMissingError());
    claimMock.mockRejectedValueOnce(new RelayWorkspaceUnavailableError());
    const sync = engine({ capture: capture() });
    await expect(sync.start()).rejects.toThrow("unavailable");
    expect(sync.snapshot().syncFailure?.cause).toBe("unknown");
    await vi.advanceTimersByTimeAsync(500);
    expect(claimMock).toHaveBeenCalledTimes(2);
    expect(pushMock).toHaveBeenCalledTimes(3);
    expect(sync.snapshot().syncFailure).toBeNull();
    await sync.stop();
  });

  it("automatically retries a generic failure from a bare claim 404", async () => {
    pushMock
      .mockRejectedValueOnce(new RelayIdentityMissingError())
      .mockRejectedValueOnce(new RelayIdentityMissingError());
    claimMock.mockRejectedValueOnce(new Error("workspace operation failed"));
    const sync = engine({ capture: capture() });
    await expect(sync.start()).rejects.toThrow("workspace operation failed");
    expect(sync.snapshot().syncFailure?.cause).toBe("unknown");
    await vi.advanceTimersByTimeAsync(500);
    expect(claimMock).toHaveBeenCalledTimes(2);
    expect(sync.snapshot().syncFailure).toBeNull();
    await sync.stop();
  });

  it("keeps a refused claim out of push and retries the claim on Try again", async () => {
    const message = "Another account already claimed this workspace.";
    pushMock.mockRejectedValueOnce(new RelayIdentityMissingError());
    claimMock.mockRejectedValueOnce(new RelayClaimRefusedError(message));
    const sync = engine({ capture: capture() });
    await expect(sync.start()).rejects.toThrow(message);
    expect(pushMock).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(2_000);
    await sync.retryNow({ countsAsAttempt: false });
    expect(claimMock).toHaveBeenCalledOnce();
    expect(sync.snapshot()).toMatchObject({
      claimingIdentity: false,
      syncFailure: { cause: "claim-refused", detail: message, attempts: 1 },
    });
    await sync.retryNow({ countsAsAttempt: true });
    expect(claimMock).toHaveBeenCalledTimes(2);
    expect(pushMock).toHaveBeenCalledTimes(2);
    expect(sync.snapshot().syncFailure).toBeNull();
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

  it("never invokes legacy TypeScript relay operations for a rooted daemon operation set", async () => {
    const operations: RelaySyncOperations = {
      claim: claimMock,
      push: vi.fn(async () => ({
        pushed: 1,
        hasMore: false,
        originsPushed: [],
        ownerAdmissionPending: [],
        sharingDeclined: [],
      })),
      pull: vi.fn(async () => pullResult()),
      recoverOrigin: vi.fn(async () => ({
        oldOriginId: "old",
        newOriginId: "new",
        sharedPrefixLength: 0,
        preservedOps: 0,
      })),
    };
    const sync = engine({ capture: capture(), operations });

    await sync.start();

    expect(operations.claim).not.toHaveBeenCalled();
    expect(operations.push).toHaveBeenCalledOnce();
    expect(operations.pull).toHaveBeenCalledOnce();
    expect(pushMock).not.toHaveBeenCalled();
    expect(pullMock).not.toHaveBeenCalled();
    expect(recoverMock).not.toHaveBeenCalled();
    await sync.stop();
  });

  it("recovers injected origin divergence without crossing into TypeScript fallback", async () => {
    const operations: RelaySyncOperations = {
      claim: claimMock,
      push: vi.fn().mockRejectedValueOnce(new RelayOriginDivergedError()).mockResolvedValue({
        pushed: 1,
        hasMore: false,
        originsPushed: [],
        ownerAdmissionPending: [],
        sharingDeclined: [],
      }),
      pull: vi.fn(async () => pullResult()),
      recoverOrigin: vi.fn(async () => ({
        oldOriginId: "old",
        newOriginId: "new",
        sharedPrefixLength: 0,
        preservedOps: 0,
      })),
    };
    const sync = engine({ capture: capture(), operations });

    await sync.start();

    expect(operations.push).toHaveBeenCalledTimes(2);
    expect(operations.recoverOrigin).toHaveBeenCalledOnce();
    expect(operations.pull).toHaveBeenCalledOnce();
    expect(pushMock).not.toHaveBeenCalled();
    expect(pullMock).not.toHaveBeenCalled();
    expect(recoverMock).not.toHaveBeenCalled();
    await sync.stop();
  });

  it("runs post-pull work after cursor commit and contains its failure", async () => {
    const calls: string[] = [];
    const cap = capture();
    pullMock.mockImplementation(async (materializePage) => {
      await materializePage([]);
      calls.push("commit");
      return pullResult();
    });
    const afterSuccessfulPull = vi.fn(async () => {
      calls.push("after-pull");
      throw new Error("bookmark projection failed");
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const sync = engine({ capture: cap, afterSuccessfulPull });

    await expect(sync.start()).resolves.toBeUndefined();
    expect(calls).toEqual(["commit", "after-pull"]);
    expect(afterSuccessfulPull).toHaveBeenCalledOnce();
    expect(sync.snapshot().lastSyncedAtMs).toBe(12345);
    expect(sync.snapshot().syncFailure).toBeNull();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("post-pull work failed"),
      expect.any(Error),
    );

    errorSpy.mockRestore();
    await sync.stop();
  });

  it("does not run post-pull work when the relay pull fails", async () => {
    pullMock.mockRejectedValue(new Error("relay unavailable"));
    const afterSuccessfulPull = vi.fn(async () => undefined);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const sync = engine({ capture: capture(), afterSuccessfulPull });

    await expect(sync.start()).rejects.toThrow("relay unavailable");
    expect(afterSuccessfulPull).not.toHaveBeenCalled();

    errorSpy.mockRestore();
    await sync.stop();
  });

  it("runs the pull-start hook before each pull request, and its end whatever the pull does", async () => {
    const calls: string[] = [];
    const pullStarting = vi.fn(() => {
      calls.push("starting");
      return () => calls.push("ended");
    });
    pullMock.mockImplementationOnce(async () => {
      calls.push("pull");
      throw new Error("relay unavailable");
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const sync = createRelaySyncEngine({
      rootDir: "/tmp/workspace",
      relay: { baseUrl: "http://relay.test", token: "token" },
      capture: capture(),
      onChange: vi.fn(),
      pullStarting,
      operations: mockOperations(),
      initialBackoffMs: 100,
    });

    await expect(sync.start()).rejects.toThrow("relay unavailable");
    expect(calls).toEqual(["starting", "pull", "ended"]);
    pushMock.mockRejectedValueOnce(new Error("offline"));
    await vi.advanceTimersByTimeAsync(100);
    expect(pushMock).toHaveBeenCalledTimes(2);
    expect(pullStarting).toHaveBeenCalledOnce();

    errorSpy.mockRestore();
    await sync.stop();
  });

  it("sends no pull request when the pull-start hook refuses, and still pushes", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const sync = createRelaySyncEngine({
      rootDir: "/tmp/workspace",
      relay: { baseUrl: "http://relay.test", token: "token" },
      capture: capture(),
      onChange: vi.fn(),
      pullStarting: () => {
        throw new Error("could not save the pull mark");
      },
      operations: mockOperations(),
    });

    await expect(sync.start()).rejects.toThrow("could not save the pull mark");
    expect(pushMock).toHaveBeenCalledOnce();
    expect(pullMock).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("relay sync failed"),
      expect.objectContaining({ message: "could not save the pull mark" }),
    );

    errorSpy.mockRestore();
    await sync.stop();
  });

  it("tells post-pull work when a pass succeeds after a failed one", async () => {
    pullMock.mockRejectedValueOnce(new Error("relay unavailable"));
    const afterSuccessfulPull = vi.fn(async (_pass: { recovered: boolean }) => undefined);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const sync = engine({ capture: capture(), afterSuccessfulPull });

    await expect(sync.start()).rejects.toThrow("relay unavailable");
    await vi.advanceTimersByTimeAsync(500);
    sync.queueSync();
    await vi.advanceTimersByTimeAsync(100);
    expect(afterSuccessfulPull.mock.calls).toEqual([
      [expect.objectContaining({ recovered: true })],
      [expect.objectContaining({ recovered: false })],
    ]);

    errorSpy.mockRestore();
    await sync.stop();
  });

  it("passes fastForwardedPaths from the pull to afterSuccessfulPull", async () => {
    const fastForwardedPaths: RelayMaterializedPath[] = [
      { versionId: "main", path: "notes/synced.md", operation: "write", contentKind: "text" },
      { versionId: "main", path: "notes/removed.md", operation: "delete", contentKind: "text" },
    ];
    pullMock.mockResolvedValueOnce(pullResult({ applied: 2, fastForwardedPaths }));
    const afterSuccessfulPull = vi.fn(async () => undefined);
    const sync = engine({ capture: capture(), afterSuccessfulPull });

    await sync.start();
    expect(afterSuccessfulPull).toHaveBeenCalledWith({
      recovered: false,
      applied: true,
      fastForwardedPaths,
    });
    await sync.stop();
  });

  it("refreshes shared channels on every pass and contains their failures (MU-C4)", async () => {
    const cap = capture();
    // The callback rejecting must not fail the workspace pass: shared-channel
    // refresh is best-effort (a revoked share can't wedge file sync).
    const syncSharedChannels = vi
      .fn<() => Promise<boolean>>()
      .mockRejectedValue(new Error("shared channel relay down"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const sync = engine({ capture: cap, syncSharedChannels });
    await sync.start();
    expect(syncSharedChannels).toHaveBeenCalledTimes(1);
    const snapshot = sync.snapshot();
    expect(snapshot.lastSyncedAtMs).toBe(12345);
    expect(snapshot.syncFailure).toBeNull();
    errorSpy.mockRestore();
    await sync.stop();
  });

  it("wires push then pull through the capture callback and reads open conflicts into the snapshot", async () => {
    const cap = capture();
    vi.mocked(cap.countOpenConflicts).mockResolvedValue(2);
    const commit = vi.fn(async () => {});
    pullMock.mockImplementation(async (materializePage) => {
      await materializePage([]);
      await commit();
      return pullResult({ conflictsOpened: 2 });
    });
    const sync = engine({ capture: cap });
    await sync.start();

    expect(pushMock).toHaveBeenCalledOnce();
    expect(pullMock).toHaveBeenCalledOnce();
    expect(pushMock.mock.invocationCallOrder[0]!).toBeLessThan(
      pullMock.mock.invocationCallOrder[0]!,
    );
    expect(commit).toHaveBeenCalledTimes(1);
    expect(sync.snapshot().conflictCount).toBe(2);
    expect(sync.snapshot().lastSyncedAtMs).toBe(12345);
  });

  it("merges push and pull declines by object after a rename", async () => {
    const decline = {
      objectId: "same-object",
      versionId: "main",
      lineagePruned: true,
      headBlobSha256: null,
      path: "before.md",
      constraint: "MAX_YDOC_UPDATE_BYTES",
      limitBytes: 20,
      observedBytes: 21,
    };
    pushMock.mockResolvedValueOnce({
      pushed: 0,
      hasMore: false,
      originsPushed: [],
      ownerAdmissionPending: [],
      sharingDeclined: [decline],
    });
    const result = pullResult();
    result.sharingDeclined = [{ ...decline, path: "after.md" }];
    pullMock.mockResolvedValueOnce(result);
    const sync = engine({ capture: capture() });
    await sync.start();
    expect(sync.snapshot().sharingDeclined).toEqual(result.sharingDeclined);
    await sync.stop();
  });

  it("keeps the same object's sharing declines in separate versions", async () => {
    const main = {
      objectId: "same-object",
      versionId: "main",
      lineagePruned: true,
      headBlobSha256: null,
      path: "large.md",
      constraint: "MAX_YDOC_UPDATE_BYTES",
      limitBytes: 20,
      observedBytes: 21,
    };
    const draft = { ...main, versionId: "draft" };
    pushMock.mockResolvedValueOnce({
      pushed: 0,
      hasMore: false,
      originsPushed: [],
      ownerAdmissionPending: [],
      sharingDeclined: [main, draft],
    });
    const result = pullResult();
    result.sharingDeclined = [{ ...draft, path: "renamed.md" }];
    pullMock.mockResolvedValueOnce(result);
    const sync = engine({ capture: capture() });
    await sync.start();
    expect(sync.snapshot().sharingDeclined).toEqual([main, ...result.sharingDeclined]);
    await sync.stop();
  });

  it("keeps every sharing decline in the workspace snapshot", async () => {
    const result = pullResult();
    result.sharingDeclined = [
      {
        path: "notes/first.md",
        objectId: "notes/first.md",
        versionId: "main",
        lineagePruned: false,
        headBlobSha256: null,
        constraint: "MAX_YDOC_UPDATE_BYTES",
        limitBytes: 20,
        observedBytes: 21,
      },
      {
        path: "notes/second.md",
        objectId: "notes/second.md",
        versionId: "main",
        lineagePruned: false,
        headBlobSha256: null,
        constraint: "MAX_YDOC_UPDATE_BYTES",
        limitBytes: 20,
        observedBytes: 21,
      },
    ];
    pullMock
      .mockResolvedValueOnce(result)
      .mockResolvedValueOnce(result)
      .mockResolvedValueOnce(pullResult());
    const sync = engine({ capture: capture() });

    await sync.start();

    expect(sync.snapshot().sharingDeclined).toEqual(result.sharingDeclined);

    sync.queueSync();
    await vi.advanceTimersByTimeAsync(100);
    expect(pullMock).toHaveBeenCalledTimes(2);
    expect(sync.snapshot().sharingDeclined).toEqual(result.sharingDeclined);

    sync.queueSync();
    await vi.advanceTimersByTimeAsync(100);
    expect(pullMock).toHaveBeenCalledTimes(3);
    expect(sync.snapshot().sharingDeclined).toEqual([]);
    await sync.stop();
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

  it("recovers, re-pushes, and retries when pull finds a diverged local origin", async () => {
    pullMock.mockRejectedValueOnce(new RelayOriginDivergedError()).mockResolvedValue(pullResult());
    const held: number[] = [];
    const push = pushMock.getMockImplementation()!;
    pushMock.mockImplementation(async () => {
      held.push(chainHeld);
      return await push();
    });
    const recover = recoverMock.getMockImplementation()!;
    recoverMock.mockImplementation(async () => {
      held.push(chainHeld);
      return await recover();
    });
    const sync = engine({ capture: capture() });
    await sync.start();

    expect(recoverMock).toHaveBeenCalledTimes(1);
    expect(pushMock).toHaveBeenCalledTimes(2);
    expect(pullMock).toHaveBeenCalledTimes(2);
    // The pushes and the recovery waited on the relay off the capture chain.
    expect(held).toEqual([0, 0, 0]);
    expect(recoverMock.mock.invocationCallOrder[0]!).toBeGreaterThan(
      pullMock.mock.invocationCallOrder[0]!,
    );
    expect(pushMock.mock.invocationCallOrder[1]!).toBeGreaterThan(
      recoverMock.mock.invocationCallOrder[0]!,
    );
    expect(pullMock.mock.invocationCallOrder[1]!).toBeGreaterThan(
      pushMock.mock.invocationCallOrder[1]!,
    );
    expect(sync.snapshot().lastSyncedAtMs).toBe(12345);
  });

  it("debounces queued sync and serializes passes through capture", async () => {
    const calls: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    pullMock
      .mockImplementationOnce(async () => {
        calls.push("first");
        await firstGate;
        return pullResult();
      })
      .mockImplementationOnce(async () => {
        calls.push("second");
        return pullResult();
      });
    const cap = capture();
    const sync = engine({ capture: cap });
    sync.queueSync();
    sync.queueSync();
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toEqual(["first"]);
    sync.queueSync();
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toEqual(["first"]);
    releaseFirst();
    await vi.runAllTimersAsync();
    expect(calls).toEqual(["first", "second"]);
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

  it("reports the first failed pass with its cause and clears it on success", async () => {
    const failures: Error[] = [
      new RelayUnreachableError(),
      new RelayBusyError(),
      new Error("relay said no"),
    ];
    const changes = vi.fn();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    pullMock.mockImplementation(async () => {
      const failure = failures.shift();
      if (failure) throw failure;
      return pullResult();
    });
    const sync = engine({ capture: capture(), onChange: changes });
    sync.queueSync();
    await vi.advanceTimersByTimeAsync(100);
    expect(sync.snapshot().syncFailure).toEqual({
      cause: "server-unreachable",
      detail: "RelayUnreachableError: dohc could not reach the server.",
      sinceMs: 12345,
      attempts: 1,
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(sync.snapshot().syncFailure).toEqual({
      cause: "server-busy",
      detail: "RelayBusyError: The server is busy.",
      sinceMs: 12345,
      attempts: 2,
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(sync.snapshot().syncFailure).toEqual({
      cause: "unknown",
      detail: "Error: relay said no",
      sinceMs: 12345,
      attempts: 3,
    });
    const changesAtFailure = changes.mock.calls.length;
    await vi.advanceTimersByTimeAsync(2000);
    expect(sync.snapshot().syncFailure).toBeNull();
    expect(changes.mock.calls.length).toBeGreaterThan(changesAtFailure);
    errorSpy.mockRestore();
  });

  it("ends a pass that quit stopped waiting for without calling it a failure", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    pushMock.mockRejectedValue(new EngineWorkspaceShuttingDownError());
    const afterPass = vi.fn(async () => false);
    const sync = engine({ capture: capture(), afterPass });
    sync.queueSync();
    await vi.advanceTimersByTimeAsync(100);
    expect(pushMock).toHaveBeenCalledTimes(1);
    expect(sync.snapshot().syncFailure).toBeNull();
    expect(afterPass).toHaveBeenCalledExactlyOnceWith({ failed: false });
    expect(errorSpy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5000);
    expect(pushMock).toHaveBeenCalledTimes(1);
    errorSpy.mockRestore();
  });

  it("runs a pass at once for Try again instead of waiting out the backoff", async () => {
    let fail = true;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    pullMock.mockImplementation(async () => {
      if (fail) throw new RelayUnreachableError();
      return pullResult();
    });
    const cap = capture();
    const sync = engine({ capture: cap });
    sync.queueSync();
    await vi.advanceTimersByTimeAsync(100);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(1);
    expect(sync.snapshot().syncFailure?.cause).toBe("server-unreachable");

    fail = false;
    await sync.retryNow({ countsAsAttempt: true });
    expect(cap.runRelaySync).toHaveBeenCalledTimes(2);
    expect(sync.snapshot().syncFailure).toBeNull();
    await vi.runAllTimersAsync();
    expect(cap.runRelaySync).toHaveBeenCalledTimes(2);
    errorSpy.mockRestore();
    await sync.stop();
  });

  it("pushes what it recorded until a push leaves nothing behind", async () => {
    const sync = engine({ capture: capture() });
    await sync.start();
    pushMock.mockClear();
    const more = {
      pushed: 500,
      hasMore: true,
      originsPushed: [],
      ownerAdmissionPending: [],
      sharingDeclined: [],
    };
    pushMock.mockResolvedValueOnce(more).mockResolvedValueOnce(more);
    await sync.pushRecorded();
    expect(pushMock).toHaveBeenCalledTimes(3);
    await vi.runOnlyPendingTimersAsync();
    expect(pushMock).toHaveBeenCalledTimes(3);
    await sync.stop();
    await sync.pushRecorded();
    expect(pushMock).toHaveBeenCalledTimes(3);
  });

  it("rejects a push of what it recorded when the pass fails", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const sync = engine({ capture: capture() });
    await sync.start();
    pushMock.mockRejectedValueOnce(new RelayUnreachableError());
    await expect(sync.pushRecorded()).rejects.toThrow(RelayUnreachableError);
    expect(sync.snapshot().syncFailure?.cause).toBe("server-unreachable");
    errorSpy.mockRestore();
    await sync.stop();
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

    it("refuses while a claim stays refused, without pushing", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const message = "Another account already claimed this workspace.";
      pushMock.mockRejectedValueOnce(new RelayIdentityMissingError());
      claimMock.mockRejectedValueOnce(new RelayClaimRefusedError(message));
      const sync = engine({ capture: capture() });
      await expect(sync.start()).rejects.toThrow(message);
      pushMock.mockClear();
      await expect(sync.drainRecorded()).rejects.toThrow(message);
      expect(pushMock).not.toHaveBeenCalled();
      errorSpy.mockRestore();
      await sync.stop();
    });

    it("refuses when sync stops while the outbox still holds changes", async () => {
      const sync = engine({ capture: capture() });
      await sync.start();
      pushMock.mockClear();
      pushMock.mockImplementationOnce(async () => {
        void sync.stop();
        return more;
      });
      await expect(sync.drainRecorded()).rejects.toThrow("sync stopped for this workspace");
      expect(pushMock).toHaveBeenCalledOnce();
    });

    it("refuses when the last push leaves changes waiting for the owner to admit them", async () => {
      const sync = engine({ capture: capture() });
      await sync.start();
      pushMock.mockClear();
      pushMock.mockResolvedValueOnce({
        ...more,
        pushed: 1,
        hasMore: false,
        ownerAdmissionPending: [
          {
            workspaceId: "workspace",
            originId: "origin",
            originSeq: 4,
            versionId: "main",
            objectId: "object",
            path: "notes.md",
          },
        ],
      });
      await expect(sync.drainRecorded()).rejects.toThrow(
        "dohc could not send every change to your server yet. 1 change is waiting for the owner to admit it.",
      );
      expect(pushMock).toHaveBeenCalledOnce();
      await sync.stop();
    });

    it("keeps draining through seven pushes in a row that send nothing, once one sends", async () => {
      const sync = engine({ capture: capture() });
      await sync.start();
      pushMock.mockClear();
      for (let pass = 0; pass < 7; pass += 1)
        pushMock.mockResolvedValueOnce({ ...more, pushed: 0 });
      pushMock.mockResolvedValueOnce(more);
      for (let pass = 0; pass < 7; pass += 1)
        pushMock.mockResolvedValueOnce({ ...more, pushed: 0 });
      await sync.drainRecorded();
      expect(pushMock).toHaveBeenCalledTimes(16);
      await sync.stop();
    });

    it("refuses instead of looping after eight pushes in a row that send nothing and report more", async () => {
      const sync = engine({ capture: capture() });
      await sync.start();
      pushMock.mockClear();
      for (let pass = 0; pass < 9; pass += 1)
        pushMock.mockResolvedValueOnce({ ...more, pushed: 0 });
      await expect(sync.drainRecorded()).rejects.toThrow(
        "dohc could not send changes to your server. It took none of them 8 times in a row and said more were waiting.",
      );
      expect(pushMock).toHaveBeenCalledTimes(8);
      await sync.stop();
    });

    it("counts only a pass that pushed, so a pull-only bootstrap pass does not end it", async () => {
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
      await sync.drainRecorded();
      expect(pushMock).toHaveBeenCalledOnce();
      expect(pushMock.mock.invocationCallOrder[0]!).toBeGreaterThan(
        pullMock.mock.invocationCallOrder[0]!,
      );
      await sync.stop();
    });
  });

  it("starts a new failure after every success, however often they alternate", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let pass = 0;
    pullMock.mockImplementation(async () => {
      pass += 1;
      if (pass % 2 === 1) throw new RelayUnreachableError();
      return pullResult();
    });
    const sync = engine({ capture: capture() });
    const seen: Array<number | null> = [];
    for (let round = 0; round < 3; round += 1) {
      await sync.retryNow({ countsAsAttempt: true });
      seen.push(sync.snapshot().syncFailure?.attempts ?? null);
      await sync.retryNow({ countsAsAttempt: true });
      seen.push(sync.snapshot().syncFailure?.attempts ?? null);
    }
    expect(seen).toEqual([1, null, 1, null, 1, null]);
    errorSpy.mockRestore();
    await sync.stop();
  });

  it("keeps the automatic retry's deadline when a retry someone asked for fails", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    pullMock.mockRejectedValue(new RelayUnreachableError());
    const cap = capture();
    const sync = engine({ capture: cap });
    sync.queueSync();
    await vi.advanceTimersByTimeAsync(100);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    await sync.retryNow({ countsAsAttempt: true });
    expect(cap.runRelaySync).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(299);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(999);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(4);
    errorSpy.mockRestore();
    await sync.stop();
  });

  it("schedules the next pass at the current interval when a retry fails with none due", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    pullMock.mockRejectedValue(new RelayUnreachableError());
    const cap = capture();
    const sync = engine({ capture: cap });
    await sync.retryNow({ countsAsAttempt: true });
    expect(cap.runRelaySync).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(499);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(2);
    errorSpy.mockRestore();
    await sync.stop();
  });

  it("leaves no backoff behind when Try again queues behind a pass that fails", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let failRunning!: () => void;
    pullMock
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            failRunning = () => reject(new RelayUnreachableError());
          }),
      )
      .mockImplementation(async () => pullResult());
    const cap = capture();
    const sync = engine({ capture: cap });
    sync.queueSync();
    await vi.advanceTimersByTimeAsync(100);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(1);

    const retried = sync.retryNow({ countsAsAttempt: true });
    expect(sync.snapshot().retrying).toBe(false);
    failRunning();
    await retried;
    expect(cap.runRelaySync).toHaveBeenCalledTimes(2);
    expect(sync.snapshot().syncFailure).toBeNull();
    await vi.runAllTimersAsync();
    expect(cap.runRelaySync).toHaveBeenCalledTimes(2);
    errorSpy.mockRestore();
    await sync.stop();
  });

  it("says a pass someone asked for is running", async () => {
    let finish!: () => void;
    pullMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(pullResult());
        }),
    );
    const sync = engine({ capture: capture() });
    const retried = sync.retryNow({ countsAsAttempt: true });
    await vi.waitFor(() => expect(sync.snapshot().retrying).toBe(true));
    finish();
    await retried;
    expect(sync.snapshot().retrying).toBe(false);
    await sync.stop();
  });

  // A retry on reconnecting or waking must not push one automatic failure to
  // two attempts, which is the toast threshold.
  it("counts a retry on reconnecting or waking toward the failure's detail, not its attempts", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    pullMock
      .mockRejectedValueOnce(new RelayUnreachableError())
      .mockRejectedValueOnce(new Error("still down"))
      .mockRejectedValueOnce(new RelayUnreachableError());
    const sync = engine({ capture: capture() });
    await sync.retryNow({ countsAsAttempt: true });
    expect(sync.snapshot().syncFailure?.attempts).toBe(1);
    await sync.retryNow({ countsAsAttempt: false });
    expect(sync.snapshot().syncFailure).toMatchObject({
      attempts: 1,
      detail: "Error: still down",
    });
    await sync.retryNow({ countsAsAttempt: true });
    expect(sync.snapshot().syncFailure?.attempts).toBe(2);
    errorSpy.mockRestore();
    await sync.stop();
  });

  it("drops an older failure when the sign-in expires", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    pullMock
      .mockRejectedValueOnce(new RelayUnreachableError())
      .mockRejectedValueOnce(new RelayUnauthorizedError());
    const sync = engine({ capture: capture() });
    sync.queueSync();
    await vi.advanceTimersByTimeAsync(100);
    expect(sync.snapshot().syncFailure).not.toBeNull();
    await vi.advanceTimersByTimeAsync(500);
    expect(sync.snapshot().authExpired).toBe(true);
    expect(sync.snapshot().syncFailure).toBeNull();
    errorSpy.mockRestore();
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

  it("a failed bootstrap pull keeps the engine pull-only until a pull succeeds", async () => {
    let fail = true;
    pullMock.mockImplementation(async () => {
      if (fail) throw new Error("offline");
      return pullResult();
    });
    const sync = createRelaySyncEngine({
      rootDir: "/tmp/workspace",
      relay: { baseUrl: "http://relay.test", token: "token" },
      operations: mockOperations(),
      capture: capture(),
      onChange: vi.fn(),
      joinBootstrap: true,
      debounceMs: 100,
      initialBackoffMs: 500,
      maxBackoffMs: 2000,
      nowMs: () => 12345,
    });
    await expect(sync.start()).rejects.toThrow("offline");
    expect(pushMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(500);
    expect(pullMock).toHaveBeenCalledTimes(2);
    expect(pushMock).not.toHaveBeenCalled();

    fail = false;
    await vi.advanceTimersByTimeAsync(1000);
    await vi.runAllTimersAsync();
    expect(pushMock).toHaveBeenCalledTimes(1);
  });

  it("recovers a bootstrap pull divergence without pushing before the first pull succeeds", async () => {
    pullMock.mockRejectedValueOnce(new RelayOriginDivergedError()).mockResolvedValue(pullResult());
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
    expect(recoverMock).toHaveBeenCalledTimes(1);
    expect(pullMock).toHaveBeenCalledTimes(2);
    expect(pushMock).not.toHaveBeenCalled();
  });

  it("queuePull runs a pass without recording a change and yields to a running, queued, or backing-off pass", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const cap = capture();
    const sync = engine({ capture: cap });
    sync.queuePull();
    await vi.advanceTimersByTimeAsync(0);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(1);
    expect(sync.snapshot().pendingChangeCount).toBe(0);

    sync.queueSync();
    sync.queuePull();
    await vi.runAllTimersAsync();
    expect(cap.runRelaySync).toHaveBeenCalledTimes(2);

    let release!: () => void;
    pullMock.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return pullResult();
    });
    sync.queuePull();
    await vi.advanceTimersByTimeAsync(0);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(3);
    sync.queuePull();
    release();
    await vi.runAllTimersAsync();
    expect(cap.runRelaySync).toHaveBeenCalledTimes(3);

    pullMock.mockRejectedValueOnce(new Error("network"));
    sync.queuePull();
    await vi.advanceTimersByTimeAsync(0);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(4);
    sync.queuePull();
    await vi.advanceTimersByTimeAsync(499);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(4);
    await vi.runAllTimersAsync();
    expect(cap.runRelaySync).toHaveBeenCalledTimes(5);
    await sync.stop();
    errorSpy.mockRestore();
  });

  it("queuePull pulls within one debounce interval of each poll while local writes keep restarting the debounce", async () => {
    const cap = capture();
    const sync = engine({ capture: cap });
    sync.queueSync();
    for (let poll = 1; poll <= 3; poll += 1) {
      sync.queuePull();
      // A write every 60 ms keeps the 100 ms debounce from ever firing.
      for (let write = 0; write < 5; write += 1) {
        sync.queueSync();
        await vi.advanceTimersByTimeAsync(60);
      }
      expect(cap.runRelaySync).toHaveBeenCalledTimes(poll);
    }
    await vi.advanceTimersByTimeAsync(100);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(4);
    expect(sync.snapshot().pendingChangeCount).toBe(0);
    await sync.stop();
  });

  it("queuePull announces its pass only when it applied ops or changed what the snapshot shows", async () => {
    const onChange = vi.fn();
    const cap = capture();
    const syncSharedChannels = vi.fn<() => Promise<boolean>>(async () => false);
    const sync = engine({ capture: cap, onChange, syncSharedChannels });
    sync.queuePull();
    await vi.advanceTimersByTimeAsync(0);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();

    pullMock.mockResolvedValueOnce(pullResult({ fetched: 1, applied: 1 }));
    sync.queuePull();
    await vi.advanceTimersByTimeAsync(0);
    expect(onChange).toHaveBeenCalledOnce();

    // The shared-channel pass told the renderer itself, and the renderer read
    // "Syncing". The end is announced, so the status does not stay there.
    onChange.mockClear();
    syncSharedChannels.mockImplementationOnce(async () => {
      expect(sync.snapshot().syncing).toBe(true);
      return true;
    });
    sync.queuePull();
    await vi.advanceTimersByTimeAsync(0);
    expect(onChange).toHaveBeenCalledOnce();
    expect(sync.snapshot().syncing).toBe(false);

    // A write mid-pass announced `syncing`, so the end is announced too.
    onChange.mockClear();
    let release!: () => void;
    pullMock.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return pullResult();
    });
    sync.queuePull();
    await vi.advanceTimersByTimeAsync(0);
    sync.queueSync();
    expect(onChange).toHaveBeenCalledOnce();
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(sync.snapshot().syncing).toBe(false);
    await sync.stop();
  });

  it("queuePull announces the end of a pass that fails, so the failure does not read as syncing", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const seen: Array<{ syncing: boolean; failing: boolean }> = [];
    const sync = engine({
      capture: capture(),
      onChange: () => {
        const snapshot = sync.snapshot();
        seen.push({ syncing: snapshot.syncing, failing: snapshot.syncFailure !== null });
      },
    });
    pullMock.mockRejectedValueOnce(new RelayUnreachableError());
    sync.queuePull();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen.at(-1)).toEqual({ syncing: false, failing: true });
    errorSpy.mockRestore();
    await sync.stop();
  });

  it("pulls on its own after each quiet interval and announces only a pull that changed something", async () => {
    const onChange = vi.fn();
    const cap = capture();
    const sync = engine({ capture: cap, onChange, idlePullMs: 1000 });
    await sync.start();
    expect(cap.runRelaySync).toHaveBeenCalledTimes(1);
    onChange.mockClear();

    await vi.advanceTimersByTimeAsync(999);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(2);
    expect(pullMock).toHaveBeenCalledTimes(2);
    expect(onChange).not.toHaveBeenCalled();
    expect(sync.snapshot().pendingChangeCount).toBe(0);

    pullMock.mockResolvedValueOnce(pullResult({ fetched: 1, applied: 1 }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(3);
    expect(onChange).toHaveBeenCalledOnce();

    await sync.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(3);
  });

  it("announces a quiet pull that fetched a change it could not apply yet", async () => {
    const onChange = vi.fn();
    const cap = capture();
    const sync = engine({ capture: cap, onChange });
    await sync.start();
    onChange.mockClear();

    pullMock.mockResolvedValueOnce(pullResult({ fetched: 1 }));
    sync.queuePull();
    await vi.advanceTimersByTimeAsync(0);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenCalledOnce();

    // The echo of this computer's own upload is skipped, and a pull that
    // fetched nothing changes nothing: both stay quiet.
    pullMock.mockResolvedValueOnce(pullResult({ fetched: 2, skipped: 2 }));
    sync.queuePull();
    await vi.advanceTimersByTimeAsync(0);
    sync.queuePull();
    await vi.advanceTimersByTimeAsync(0);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(4);
    expect(onChange).toHaveBeenCalledOnce();
    await sync.stop();
  });

  it("restarts the quiet interval after every pass and leaves a failed pull's retry to the backoff", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const cap = capture();
    const sync = engine({ capture: cap, idlePullMs: 1000 });
    await sync.start();

    await vi.advanceTimersByTimeAsync(600);
    sync.queueSync();
    await vi.advanceTimersByTimeAsync(100);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(999);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(3);

    pullMock.mockRejectedValueOnce(new Error("network"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(499);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(1000);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(6);

    await sync.stop();
    errorSpy.mockRestore();
  });

  it("pulls when the relay reports a change past the last pull, then waits past the new cursor", async () => {
    const waits = relayWaits();
    const cap = capture();
    pullMock.mockResolvedValueOnce(pullResult({ nextCursor: 5 }));
    const sync = engine({ capture: cap, waitForChange: waits.wait });
    await sync.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(waits.sinces()).toEqual([5]);

    pullMock.mockResolvedValueOnce(pullResult({ fetched: 1, applied: 1, nextCursor: 7 }));
    waits.answer(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(2);
    expect(waits.sinces()).toEqual([5, 7]);

    waits.answer(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(waits.sinces()).toEqual([5, 7, 7]);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(2);

    await sync.stop();
    expect(waits.current()?.signal.aborted).toBe(true);
  });

  it("pulls a change the relay reports while another pass runs", async () => {
    const waits = relayWaits();
    const cap = capture();
    pullMock.mockResolvedValueOnce(pullResult({ nextCursor: 5 }));
    const sync = engine({ capture: cap, waitForChange: waits.wait });
    await sync.start();
    await vi.advanceTimersByTimeAsync(0);

    let finishPull!: () => void;
    pullMock.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        finishPull = resolve;
      });
      return pullResult({ nextCursor: 5 });
    });
    sync.queueSync();
    await vi.advanceTimersByTimeAsync(100);
    waits.answer(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(2);
    finishPull();
    await vi.advanceTimersByTimeAsync(0);

    expect(waits.sinces()).toEqual([5, 5]);
    pullMock.mockResolvedValueOnce(pullResult({ fetched: 1, applied: 1, nextCursor: 6 }));
    waits.answer(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(3);
    expect(waits.sinces()).toEqual([5, 5, 6]);
    await sync.stop();
  });

  it("backs the wait off when a pull does not move past a reported change, or the wait fails", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const waits = relayWaits();
    const cap = capture();
    pullMock.mockImplementation(async () => pullResult({ nextCursor: 5 }));
    const sync = engine({ capture: cap, waitForChange: waits.wait });
    await sync.start();
    await vi.advanceTimersByTimeAsync(0);

    waits.answer(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(2);
    expect(waits.sinces()).toEqual([5]);
    await vi.advanceTimersByTimeAsync(499);
    expect(waits.sinces()).toEqual([5]);
    await vi.advanceTimersByTimeAsync(1);
    expect(waits.sinces()).toEqual([5, 5]);
    waits.answer(true);
    await vi.advanceTimersByTimeAsync(999);
    expect(waits.sinces()).toEqual([5, 5]);
    await vi.advanceTimersByTimeAsync(1);
    expect(waits.sinces()).toEqual([5, 5, 5]);

    waits.fail(new Error("relay unavailable"));
    await vi.advanceTimersByTimeAsync(1999);
    expect(waits.sinces()).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(waits.sinces()).toHaveLength(4);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(3);
    await sync.stop();
    errorSpy.mockRestore();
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

  it("costs an idle minute three held reads and no pass", async () => {
    const cap = capture();
    const reads: number[] = [];
    const sync = engine({
      capture: cap,
      idlePullMs: 5 * 60_000,
      waitForChange: (since) => {
        reads.push(since);
        return new Promise((resolve) =>
          setTimeout(() => resolve({ hasMore: false, watched: false }), 25_000),
        );
      },
    });
    await sync.start();
    const passesAtStart = vi.mocked(cap.runRelaySync).mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(vi.mocked(cap.runRelaySync).mock.calls.length - passesAtStart).toBe(0);
    expect(reads).toHaveLength(3);

    const polled = capture();
    const polling = engine({ capture: polled, idlePullMs: 5_000 });
    await polling.start();
    const polledAtStart = vi.mocked(polled.runRelaySync).mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(vi.mocked(polled.runRelaySync).mock.calls.length - polledAtStart).toBe(12);
    await polling.stop();
    // This read ignores its abort, so stop waits for the hold to end.
    const readsAtStop = reads.length;
    const stopping = sync.stop();
    await vi.advanceTimersByTimeAsync(25_000);
    await stopping;
    expect(reads).toHaveLength(readsAtStop);
  });

  it("waits on stop for a held read that ignores its abort, alongside the running pass", async () => {
    const waits = relayWaits({ ignoreAbort: true });
    const cap = capture();
    const sync = engine({ capture: cap, waitForChange: waits.wait });
    await sync.start();
    await vi.advanceTimersByTimeAsync(0);
    let finishPull!: () => void;
    pullMock.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        finishPull = resolve;
      });
      return pullResult();
    });
    sync.queueSync();
    await vi.advanceTimersByTimeAsync(100);

    const stops: string[] = [];
    const first = sync.stop().then(() => stops.push("first"));
    const second = sync.stop().then(() => stops.push("second"));
    expect(waits.current()?.signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    finishPull();
    await vi.advanceTimersByTimeAsync(0);
    expect(stops).toEqual([]);

    waits.answer(true);
    await Promise.all([first, second]);
    expect(stops).toEqual(["first", "second"]);
    expect(waits.sinces()).toHaveLength(1);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(2);
  });

  it("aborts the read at once for a new cursor, and starts only the newest after the old read ends", async () => {
    const waits = relayWaits({ ignoreAbort: true });
    const cap = capture();
    pullMock.mockResolvedValueOnce(pullResult({ nextCursor: 5 }));
    const sync = engine({ capture: cap, waitForChange: waits.wait });
    await sync.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(waits.sinces()).toEqual([5]);

    pullMock.mockResolvedValueOnce(pullResult({ nextCursor: 6 }));
    await sync.retryNow({ countsAsAttempt: true });
    expect(waits.read(0).signal.aborted).toBe(true);
    pullMock.mockResolvedValueOnce(pullResult({ nextCursor: 7 }));
    await sync.retryNow({ countsAsAttempt: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect(waits.sinces()).toEqual([5]);

    waits.read(0).resolve(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(waits.sinces()).toEqual([5, 7]);
    expect(cap.runRelaySync).toHaveBeenCalledTimes(3);
    expect(waits.read(1).signal.aborted).toBe(false);
    const stopping = sync.stop();
    waits.read(1).resolve(false);
    await stopping;
  });

  it("ignores a refused sign-in from a read that was replaced or stopped", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const waits = relayWaits({ ignoreAbort: true });
    const onChange = vi.fn();
    const cap = capture();
    pullMock.mockResolvedValueOnce(pullResult({ nextCursor: 5 }));
    const sync = engine({ capture: cap, onChange, waitForChange: waits.wait });
    await sync.start();
    await vi.advanceTimersByTimeAsync(0);

    pullMock.mockResolvedValueOnce(pullResult({ nextCursor: 6 }));
    await sync.retryNow({ countsAsAttempt: true });
    onChange.mockClear();
    waits.read(0).reject(new RelayUnauthorizedError());
    await vi.advanceTimersByTimeAsync(0);
    expect(sync.snapshot().authExpired).toBe(false);
    expect(waits.sinces()).toEqual([5, 6]);

    const stopping = sync.stop();
    waits.read(1).reject(new RelayUnauthorizedError());
    await stopping;
    expect(sync.snapshot().authExpired).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("leaves no wait timer behind when it stops during a wait's backoff", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const waits = relayWaits();
    const sync = engine({ capture: capture(), waitForChange: waits.wait });
    await sync.start();
    await vi.advanceTimersByTimeAsync(0);
    waits.fail(new Error("relay unavailable"));
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);

    await sync.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(waits.sinces()).toHaveLength(1);
    errorSpy.mockRestore();
  });

  it("waits on stop for the coordinate read and for a refused read's body to be released", async () => {
    const bootstraps: Array<{ signal: AbortSignal; answer: () => void }> = [];
    let releaseBody!: () => void;
    let bodyCancelled!: () => void;
    const cancelling = new Promise<void>((resolve) => {
      bodyCancelled = resolve;
    });
    const fetch = vi.fn(async (resource: string | URL | Request, init?: RequestInit) => {
      if (String(resource).endsWith("/bootstrap")) {
        return await new Promise<Response>((resolve) => {
          bootstraps.push({
            signal: init!.signal!,
            answer: () =>
              resolve(
                Response.json({
                  ok: true,
                  hasContent: true,
                  replicationEpoch: "e",
                  streamIdentity: "s",
                }),
              ),
          });
        });
      }
      const body = new ReadableStream({
        cancel: () => {
          bodyCancelled();
          return new Promise<void>((resolve) => {
            releaseBody = resolve;
          });
        },
      });
      return new Response(body, { status: 409 });
    });
    const relay = { baseUrl: "http://relay.test", token: "token", fetch };

    const first = engine({
      capture: capture(),
      waitForChange: createRelayLogWait({ workspaceId: "w", relay }),
    });
    await first.start();
    await vi.advanceTimersByTimeAsync(0);
    let firstStopped = false;
    const firstStopping = first.stop().then(() => {
      firstStopped = true;
    });
    expect(bootstraps[0]!.signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(firstStopped).toBe(false);
    bootstraps[0]!.answer();
    await firstStopping;
    expect(fetch).toHaveBeenCalledTimes(1);

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const second = engine({
      capture: capture(),
      waitForChange: createRelayLogWait({ workspaceId: "w", relay }),
    });
    await second.start();
    await vi.advanceTimersByTimeAsync(0);
    bootstraps[1]!.answer();
    await cancelling;
    let secondStopped = false;
    const secondStopping = second.stop().then(() => {
      secondStopped = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(secondStopped).toBe(false);
    releaseBody();
    await secondStopping;
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("waits on stop for a version refusal's body to be released", async () => {
    const refused = Response.json({ ok: false, code: "api_version_too_new" }, { status: 400 });
    const relay = {
      baseUrl: "http://relay.test",
      token: "token",
      fetch: relayApiFetch(async (resource) =>
        String(resource).endsWith("/bootstrap")
          ? Response.json({
              ok: true,
              hasContent: true,
              replicationEpoch: "e",
              streamIdentity: "s",
            })
          : refused,
      ),
    };
    let releaseBody!: () => void;
    const cancel = vi.spyOn(ReadableStream.prototype, "cancel").mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          releaseBody = resolve;
        }),
    );
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const sync = engine({
        capture: capture(),
        waitForChange: createRelayLogWait({ workspaceId: "w", relay }),
      });
      await sync.start();
      await vi.waitFor(() => expect(cancel).toHaveBeenCalled());
      expect(cancel.mock.contexts).toEqual([refused.body]);
      let stopped = false;
      const stopping = sync.stop().then(() => {
        stopped = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(stopped).toBe(false);
      releaseBody();
      await stopping;
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      cancel.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("treats typed 401 as terminal authExpired and stops accumulating queued work", async () => {
    pushMock.mockImplementation(async () => {
      throw new RelayUnauthorizedError();
    });
    const sync = engine({ capture: capture() });
    await expect(sync.start()).rejects.toBeInstanceOf(RelayUnauthorizedError);
    expect(sync.snapshot().authExpired).toBe(true);
    expect(pullMock).not.toHaveBeenCalled();
    sync.queueSync();
    expect(sync.snapshot().pendingChangeCount).toBe(0);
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

  it("replaces an earlier sync failure with the update the server asks for", async () => {
    let refuse = false;
    pullMock.mockImplementation(async () => {
      if (refuse) throw new RelayApiVersionError("server");
      throw new Error("network");
    });
    const sync = engine({ capture: capture() });
    sync.queueSync();
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(500);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sync.snapshot().syncFailure?.attempts).toBe(3);
    refuse = true;
    await vi.advanceTimersByTimeAsync(2000);
    expect(sync.snapshot().updateRequired).toBe("server");
    expect(sync.snapshot().syncFailure).toBeNull();
    await sync.stop();
  });
});

it("keeps owner admission pending after a successful pull and clears it only after publication", async () => {
  const pending = {
    workspaceId: "workspace",
    originId: "origin",
    originSeq: 4,
    versionId: "main",
    objectId: "object",
    path: "notes.md",
  };
  pushMock.mockResolvedValueOnce({
    pushed: 0,
    hasMore: false,
    originsPushed: [],
    sharingDeclined: [],
    ownerAdmissionPending: [pending],
  });
  const sync = engine({ capture: capture() });
  await sync.start();
  expect(sync.snapshot().ownerAdmissionPending).toEqual([pending]);
  expect(sync.snapshot().pendingChangeCount).toBe(1);
  await vi.advanceTimersByTimeAsync(500);
  expect(sync.snapshot().ownerAdmissionPending).toEqual([]);
  expect(sync.snapshot().pendingChangeCount).toBe(0);
  await sync.stop();
});

it("keeps a held History save pending and waits out a backoff instead of pushing again at once", async () => {
  const held = {
    workspaceId: "workspace",
    originId: "origin",
    originSeq: 4,
    versionId: "main",
    objectId: "object",
    path: "notes.md",
    historyHeld: { limitBytes: 10, observedBytes: 12 },
  };
  pushMock.mockResolvedValue({
    pushed: 0,
    hasMore: true,
    originsPushed: [],
    sharingDeclined: [],
    ownerAdmissionPending: [held],
  });
  const sync = engine({ capture: capture() });
  await sync.start();
  const pushes = pushMock.mock.calls.length;
  await vi.advanceTimersByTimeAsync(400);
  expect(pushMock.mock.calls.length).toBe(pushes);
  await vi.advanceTimersByTimeAsync(200);
  expect(pushMock.mock.calls.length).toBe(pushes + 1);
  expect(sync.snapshot().ownerAdmissionPending).toEqual([held]);
  expect(sync.snapshot().pendingChangeCount).toBe(1);
  await sync.pushRecorded();
  await sync.stop();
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
  const live = () => new AbortController().signal;
  const bootstrapEngine = () =>
    createRelaySyncEngine({
      rootDir: "/tmp/workspace",
      relay: { baseUrl: "http://relay.test", token: "token" },
      operations: mockOperations(),
      capture: capture(),
      onChange: vi.fn(),
      joinBootstrap: true,
      debounceMs: 100,
      initialBackoffMs: 500,
      maxBackoffMs: 2000,
      nowMs: () => 12345,
    });
  function pullTimes() {
    const started = Date.now();
    const times: number[] = [];
    pullMock.mockImplementation(async () => {
      times.push(Date.now() - started);
      return pullResult();
    });
    return times;
  }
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

  it("skips the pull of a move that stopped waiting during the push, and keeps the write's debounce", async () => {
    const sync = engine({ capture: capture() });
    await sync.start();
    pushMock.mockClear();
    pullMock.mockClear();
    sync.queueSync();
    await vi.advanceTimersByTimeAsync(50);
    const held = heldPush();
    const controller = new AbortController();
    const guarded = sync.catchUp({ signal: controller.signal });
    await held.entered;
    controller.abort();
    held.release();
    await guarded;
    expect(pullMock).not.toHaveBeenCalled();
    expect(sync.snapshot()).toMatchObject({ syncing: false, syncFailure: null });
    await vi.advanceTimersByTimeAsync(49);
    expect(pushMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(pushMock).toHaveBeenCalledTimes(2);
    expect(pullMock).toHaveBeenCalledTimes(1);
    await sync.stop();
  });

  it("keeps a pull deadline while writes and later guards arrive", async () => {
    const sync = engine({ capture: capture() });
    await sync.start();
    const times = pullTimes();
    sync.queueSync();
    sync.queuePull();
    for (let guard = 0; guard < 3; guard += 1) {
      await vi.advanceTimersByTimeAsync(30);
      sync.queueSync();
      await sync.catchUp({ signal: live() });
    }
    // The pull asked for at 0 runs at 100. Its pass carries the writes, so the
    // debounce they moved to 190 never fires.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(times).toEqual([30, 60, 90, 100]);
    await sync.stop();
  });

  it("runs a backlog a guard pass left one debounce after that pass, whatever writes and later guards arrive", async () => {
    const sync = engine({ capture: capture() });
    await sync.start();
    pushMock.mockClear();
    const times = pullTimes();
    pushMock.mockResolvedValue(pushed(true));
    await sync.catchUp({ signal: live() });
    for (let guard = 0; guard < 3; guard += 1) {
      await vi.advanceTimersByTimeAsync(30);
      sync.queueSync();
      await sync.catchUp({ signal: live() });
    }
    pushMock.mockResolvedValue(pushed());
    await vi.advanceTimersByTimeAsync(10);
    expect(times).toEqual([0, 30, 60, 90, 100]);
    expect(pushMock).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(times).toEqual([0, 30, 60, 90, 100]);
    await sync.stop();
  });

  it("finishes a pull already under way when the move stops waiting", async () => {
    const afterSuccessfulPull = vi.fn(async () => undefined);
    const sync = engine({ capture: capture(), afterSuccessfulPull });
    await sync.start();
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    pullMock.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return pullResult({ fetched: 1, applied: 1, nextCursor: 3 });
    });
    const controller = new AbortController();
    const guarded = sync.catchUp({ signal: controller.signal });
    await entered.promise;
    controller.abort();
    release.resolve();
    await guarded;
    expect(afterSuccessfulPull).toHaveBeenCalledTimes(2);
    expect(sync.snapshot()).toMatchObject({ syncing: false, syncFailure: null });
    await sync.stop();
  });

  it("leaves a bootstrap engine pull-only when the move stopped waiting", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const sync = bootstrapEngine();
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    pullMock.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      throw new RelayUnreachableError();
    });
    const started = sync.start().catch(() => undefined);
    await entered.promise;
    const controller = new AbortController();
    const guarded = sync.catchUp({ signal: controller.signal });
    controller.abort();
    release.resolve();
    await started;
    await guarded;
    expect(pullMock).toHaveBeenCalledTimes(1);
    await sync.retryNow({ countsAsAttempt: true });
    expect(pullMock).toHaveBeenCalledTimes(2);
    expect(pushMock).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(pushMock).toHaveBeenCalledTimes(1);
    expect(pushMock.mock.invocationCallOrder[0]!).toBeGreaterThan(
      pullMock.mock.invocationCallOrder[1]!,
    );
    await sync.stop();
    errorSpy.mockRestore();
  });

  it("brings a bootstrap engine to a normal pass one debounce after a guard's first pull", async () => {
    const sync = bootstrapEngine();
    await sync.catchUp({ signal: live() });
    expect(pullMock).toHaveBeenCalledTimes(1);
    expect(pushMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(99);
    expect(pushMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(pushMock).toHaveBeenCalledTimes(1);
    expect(pullMock).toHaveBeenCalledTimes(2);
    await sync.stop();
  });

  it.each(["a relay watch notification", "a direct pull request"])(
    "pulls for %s that arrived while a guard's push was held",
    async (request) => {
      const waits = relayWaits();
      pullMock.mockResolvedValueOnce(pullResult({ nextCursor: 5 }));
      const sync = engine({ capture: capture(), waitForChange: waits.wait, idlePullMs: 60_000 });
      await sync.start();
      await vi.advanceTimersByTimeAsync(0);
      pushMock.mockClear();
      pullMock.mockClear();
      pullMock.mockImplementation(async () =>
        pullResult({ fetched: 1, applied: 1, nextCursor: 6 }),
      );
      const held = heldPush();
      const controller = new AbortController();
      const guarded = sync.catchUp({ signal: controller.signal });
      await held.entered;
      if (request === "a relay watch notification") waits.answer(true);
      else sync.queuePull();
      await vi.advanceTimersByTimeAsync(0);
      controller.abort();
      held.release();
      await guarded;
      await vi.advanceTimersByTimeAsync(0);
      expect(pullMock).toHaveBeenCalledTimes(1);
      expect(pushMock).toHaveBeenCalledTimes(2);
      await sync.stop();
    },
  );

  it("keeps the due time of a pull asked for during a held guard push while writes and later guards arrive", async () => {
    const sync = engine({ capture: capture() });
    await sync.start();
    const times = pullTimes();
    const held = heldPush();
    const controller = new AbortController();
    const guarded = sync.catchUp({ signal: controller.signal });
    await held.entered;
    sync.queueSync();
    sync.queuePull();
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    held.release();
    await guarded;
    for (let guard = 0; guard < 3; guard += 1) {
      await vi.advanceTimersByTimeAsync(20);
      sync.queueSync();
      await sync.catchUp({ signal: live() });
    }
    await vi.advanceTimersByTimeAsync(1_000);
    expect(times).toEqual([30, 50, 70, 100]);
    await sync.stop();
  });
});
