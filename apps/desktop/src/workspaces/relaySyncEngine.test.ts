import {
  RelayOriginDivergedError,
  RelayUnauthorizedError,
  RelayIdentityMissingError,
  RelayUnreachableError,
  RelayWorkspaceUnavailableError,
  type MaterializeRelayPullPage,
  type PullWorkspaceFromRelayResult,
  type PushWorkspaceToRelayResult,
  type RelayMaterializedPath,
} from "@dohc/workspace-contracts/relay";
import { DaemonRefusalError, VersionFilesError } from "@dohc/workspace-engine-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RelayBusyError, RelayLimitReachedError } from "./engineRelayClient";
import { createRelaySyncEngine, type RelaySyncOperations } from "./relaySyncEngine";
import { createRelayLogWait, type RelayLogChange } from "./relayLogWait";
import { assertServerKeepsWorkspace, probeRelayWorkspace } from "./relayWorkspaceProbe";
import { sentEverything } from "./ownerOnlyThreads";
import type { WorkspaceEngineCapture } from "./workspaceEngineCapture";
import { join } from "node:path";
import type { RosterAnswer } from "@dohc/automation-executor/roster-listing";
import { createShareRosters } from "../automations/shareRoster";
import { createRegistryStore } from "./registryStore";
import { createTestScratch } from "./testTemp";

// The push/pull transport is injected; the capture is not over-mocked — its
// runRelaySync invokes the engine's real callback (the closure under test in
// relaySyncEngine.ts) and honors the commit-after-materialization contract,
// exactly like the real capture implementation.
const claimMock = vi.fn<() => Promise<void>>();
const pushMock = vi.fn<RelaySyncOperations["push"]>();
const sendLargeFilesMock = vi.fn<NonNullable<RelaySyncOperations["sendLargeFiles"]>>();
const pullMock =
  vi.fn<(materializePage: MaterializeRelayPullPage) => Promise<PullWorkspaceFromRelayResult>>();
const recoverMock = vi.fn<RelaySyncOperations["recoverOrigin"]>();

function mockOperations(): RelaySyncOperations {
  return {
    claim: claimMock,
    push: pushMock,
    sendLargeFiles: sendLargeFilesMock,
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
    refetched: false,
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
    combineCanvasLayouts: vi.fn(async () => 0),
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
  joinBootstrap?: boolean;
  onChange?: (change: { files: boolean }) => void;
  syncSharedChannels?: () => Promise<boolean>;
  afterSuccessfulPull?: (pass: {
    recovered: boolean;
    applied: boolean;
    uploadRefused: boolean;
    fastForwardedPaths: readonly RelayMaterializedPath[];
  }) => Promise<void>;
  afterPass?: (pass: { failed: boolean }) => Promise<boolean>;
  pagePulled?: (paths: readonly RelayMaterializedPath[]) => void;
  pullStarting?: () => () => void;
  operations?: RelaySyncOperations;
  idlePullMs?: number;
  waitForChange?: (since: number, signal: AbortSignal) => Promise<RelayLogChange>;
}) {
  return createRelaySyncEngine({
    rootDir: "/tmp/workspace",
    relay: { baseUrl: "http://relay.test", token: "token" },
    capture: input.capture,
    joinBootstrap: input.joinBootstrap ?? false,
    onChange: input.onChange ?? vi.fn(),
    ...(input.syncSharedChannels ? { syncSharedChannels: input.syncSharedChannels } : {}),
    ...(input.afterSuccessfulPull ? { afterSuccessfulPull: input.afterSuccessfulPull } : {}),
    ...(input.afterPass ? { afterPass: input.afterPass } : {}),
    ...(input.pagePulled ? { pagePulled: input.pagePulled } : {}),
    ...(input.pullStarting ? { pullStarting: input.pullStarting } : {}),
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
  sendLargeFilesMock
    .mockReset()
    .mockResolvedValue({ accepted: true, hasChanges: false, hasMore: false, refused: [] });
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

describe("large files", () => {
  const sent = { accepted: true as const, hasChanges: false, hasMore: false, refused: [] };
  const refused = {
    ...sent,
    refused: [{ versionId: "main", objectId: "film", sha256: "a", code: "QUOTA_EXCEEDED" }],
  };
  const pushed = { pushed: 1, hasMore: false, originsPushed: [], ownerAdmissionPending: [] };

  it("leave ordinary sync alone when the desktop has no large-file sender", async () => {
    const operations = mockOperations();
    delete operations.sendLargeFiles;
    const sync = engine({ capture: capture(), operations });
    await sync.start();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(pushMock).toHaveBeenCalledTimes(1);
    expect(pullMock).toHaveBeenCalledTimes(1);
    await sync.stop();
  });

  it("go after other changes, a while at a time, with a pull in between", async () => {
    const events: string[] = [];
    let backlog = true;
    pushMock.mockImplementation(async () => {
      events.push("push");
      const hasMore = backlog;
      backlog = false;
      return { ...pushed, hasMore, sharingDeclined: [] };
    });
    sendLargeFilesMock
      .mockImplementationOnce(async () => (events.push("send"), { ...sent, hasMore: true }))
      .mockImplementationOnce(async () => (events.push("send"), { ...sent, hasChanges: true }))
      .mockImplementation(async () => (events.push("send"), sent));
    pullMock.mockImplementation(async () => (events.push("pull"), pullResult()));
    const sync = engine({ capture: capture() });
    await sync.start();
    expect(events).toEqual(["push", "pull"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(events.splice(0)).toEqual(["push", "pull", "push", "send", "pull"]);
    expect(sync.snapshot()).toMatchObject({ pendingChangeCount: 1, lastSyncedAtMs: null });
    await vi.advanceTimersByTimeAsync(1);
    expect(events.splice(0)).toEqual(["push", "send", "push", "pull"]);
    expect(sync.snapshot()).toMatchObject({ pendingChangeCount: 0, lastSyncedAtMs: 12345 });
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(events).toEqual([]);
    await sync.stop();
  });

  it.each([
    { answer: "takes none", minutes: 10, send: async () => ({ accepted: false as const }) },
    { answer: "has no room for one", minutes: 10, send: async () => refused },
    { answer: "fails", minutes: 1, send: () => Promise.reject(new RelayUnreachableError()) },
  ])("wait $minutes min when the server $answer, and nothing else does", async (answer) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    sendLargeFilesMock.mockImplementation(answer.send);
    const sync = engine({ capture: capture() });
    await sync.start();
    expect(sync.snapshot()).toMatchObject({ syncFailure: null, lastSyncedAtMs: 12345 });
    sync.queuePull();
    await vi.advanceTimersByTimeAsync(answer.minutes * 60_000 - 1);
    expect(pullMock).toHaveBeenCalledTimes(2);
    expect(sendLargeFilesMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sendLargeFilesMock).toHaveBeenCalledTimes(2);
    // A new change here can be a file with room, and someone can ask for a try.
    sync.queueSync();
    await vi.advanceTimersByTimeAsync(100);
    expect(sendLargeFilesMock).toHaveBeenCalledTimes(3);
    await sync.retryNow({ countsAsAttempt: true });
    expect(sendLargeFilesMock).toHaveBeenCalledTimes(4);
    await sync.stop();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(sendLargeFilesMock).toHaveBeenCalledTimes(4);
  });

  it("go on past one that is refused", async () => {
    sendLargeFilesMock
      .mockResolvedValueOnce({ ...refused, hasMore: true })
      .mockResolvedValue(refused);
    const sync = engine({ capture: capture() });
    await sync.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(sendLargeFilesMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sendLargeFilesMock).toHaveBeenCalledTimes(2);
    await sync.stop();
  });

  it.each([true, false])(
    "keeps a newer edit pending during its debounce, previous scan hasMore=%s",
    async (hasMore) => {
      const sync = engine({ capture: capture() });
      sendLargeFilesMock.mockImplementationOnce(async () => {
        sync.queueSync();
        return { ...sent, hasChanges: true, hasMore };
      });
      await sync.start();
      expect(pushMock).toHaveBeenCalledTimes(2);
      expect(sync.snapshot()).toMatchObject({ pendingChangeCount: 1, lastSyncedAtMs: null });
      await vi.advanceTimersByTimeAsync(99);
      expect(sendLargeFilesMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(sendLargeFilesMock).toHaveBeenCalledTimes(2);
      expect(sync.snapshot()).toMatchObject({ pendingChangeCount: 0, lastSyncedAtMs: 12345 });
      await sync.stop();
    },
  );

  it("scans a reopened home even if an ordinary backlog drains during a long pull", async () => {
    const operations = mockOperations();
    pushMock.mockResolvedValueOnce({ ...pushed, hasMore: true, sharingDeclined: [] });
    operations.pull = async (runBatch, filesArriving) => {
      await filesArriving();
      return runBatch(pullMock);
    };
    const sync = engine({ capture: capture(), operations });
    await sync.start();
    expect(pushMock).toHaveBeenCalledTimes(2);
    expect(sendLargeFilesMock).not.toHaveBeenCalled();
    expect(sync.snapshot()).toMatchObject({ pendingChangeCount: 1, lastSyncedAtMs: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(sendLargeFilesMock).toHaveBeenCalledTimes(1);
    expect(sync.snapshot()).toMatchObject({ pendingChangeCount: 0, lastSyncedAtMs: 12345 });
    await sync.stop();
  });

  it("checks a joined home even if sharing takes the first continuation", async () => {
    const sync = engine({ capture: capture(), joinBootstrap: true });
    await sync.start();
    await sync.pushRecorded();
    expect(sendLargeFilesMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(sendLargeFilesMock).toHaveBeenCalledTimes(1);
    await sync.stop();
  });

  it.each([false, true])(
    "honors refusal backoff when a backlog drains during a long pull, manual=%s",
    async (manual) => {
      const operations = mockOperations();
      operations.pull = async (runBatch, filesArriving) => {
        await filesArriving();
        return runBatch(pullMock);
      };
      const sync = engine({ capture: capture(), operations });
      sendLargeFilesMock.mockResolvedValueOnce(refused);
      await sync.start();
      expect(sendLargeFilesMock).toHaveBeenCalledTimes(1);
      pushMock.mockResolvedValueOnce({ ...pushed, hasMore: true, sharingDeclined: [] });
      if (manual) await sync.retryNow({ countsAsAttempt: true });
      else sync.queuePull();
      await vi.advanceTimersByTimeAsync(500);
      expect(sendLargeFilesMock).toHaveBeenCalledTimes(manual ? 2 : 1);
      await vi.advanceTimersByTimeAsync(600000);
      expect(sendLargeFilesMock).toHaveBeenCalledTimes(2);
      await sync.stop();
    },
  );

  it.each(["busy", "unsupported"])(
    "pushes a change already recorded before the next file fails, server %s",
    async (response) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const journal: string[] = [];
      const published: string[] = [];
      pushMock.mockImplementation(async () => {
        const toSend = journal.splice(0);
        published.push(...toSend);
        return { ...pushed, pushed: toSend.length, sharingDeclined: [] };
      });
      sendLargeFilesMock.mockImplementationOnce(async () => {
        journal.push("first.mov");
        if (response === "busy") throw new RelayBusyError();
        return { accepted: false as const };
      });
      const sync = engine({ capture: capture() });
      await sync.start();
      expect(published).toEqual(["first.mov"]);
      expect(sync.snapshot()).toMatchObject({ pendingChangeCount: 0, lastSyncedAtMs: 12345 });
      const delay = response === "busy" ? 60_000 : 600_000;
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(sendLargeFilesMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(sendLargeFilesMock).toHaveBeenCalledTimes(2);
      await sync.stop();
    },
  );

  it("resume after an ordinary push during a long download", async () => {
    sendLargeFilesMock.mockResolvedValueOnce({ ...sent, hasMore: true });
    const operations = mockOperations();
    operations.pull = async (runBatch, filesArriving) => {
      await filesArriving();
      return runBatch(pullMock);
    };
    const sync = engine({ capture: capture(), operations });
    await sync.start();
    expect(pushMock).toHaveBeenCalledTimes(2);
    expect(sync.snapshot()).toMatchObject({ pendingChangeCount: 1, lastSyncedAtMs: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(sendLargeFilesMock).toHaveBeenCalledTimes(2);
    expect(sync.snapshot().pendingChangeCount).toBe(0);
    await sync.stop();
  });

  it("leave a failed pull's backoff in place when a refusal is due for retry", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    sendLargeFilesMock.mockResolvedValueOnce(refused);
    const sync = engine({ capture: capture() });
    await sync.start();
    await vi.advanceTimersByTimeAsync(10 * 60_000 - 100);
    pullMock.mockRejectedValueOnce(new RelayBusyError());
    sync.queuePull();
    await vi.advanceTimersByTimeAsync(100);
    expect(pullMock).toHaveBeenCalledTimes(2);
    expect(sendLargeFilesMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(400);
    expect(sendLargeFilesMock).toHaveBeenCalledTimes(2);
    await sync.stop();
  });

  it("send the files after a refusal on the next pass even when the pull failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    sendLargeFilesMock.mockResolvedValueOnce({ ...refused, hasMore: true });
    pullMock.mockRejectedValueOnce(new RelayUnreachableError());
    const sync = engine({ capture: capture() });
    await expect(sync.start()).rejects.toBeInstanceOf(RelayUnreachableError);
    await vi.advanceTimersByTimeAsync(500);
    expect(sendLargeFilesMock).toHaveBeenCalledTimes(2);
    await sync.stop();
  });

  it.each(["pushRecorded", "drainRecorded"] as const)(
    "keep a retry that comes due while a pull runs and %s queues behind it",
    async (method) => {
      sendLargeFilesMock.mockResolvedValueOnce(refused);
      const sync = engine({ capture: capture() });
      await sync.start();
      await vi.advanceTimersByTimeAsync(10 * 60_000 - 100);
      const held = Promise.withResolvers<PullWorkspaceFromRelayResult>();
      pullMock.mockReturnValueOnce(held.promise);
      sync.queuePull();
      await vi.advanceTimersByTimeAsync(100);
      expect(pullMock).toHaveBeenCalledTimes(2);
      const queued = sync[method]();
      held.resolve(pullResult());
      await queued;
      await vi.advanceTimersByTimeAsync(1);
      expect(sendLargeFilesMock).toHaveBeenCalledTimes(2);
      await sync.stop();
    },
  );

  it.each(["pushRecorded", "drainRecorded"] as const)(
    "check a new file after %s runs before the first send",
    async (method) => {
      const sync = engine({ capture: capture() });
      await sync.start();
      sync.queueSync();
      await sync[method]();
      expect(sendLargeFilesMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(sendLargeFilesMock).toHaveBeenCalledTimes(2);
      expect(sync.snapshot().pendingChangeCount).toBe(0);
      await sync.stop();
    },
  );

  it("do not mistake a failed pull's pending count for a new edit after a refusal", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    sendLargeFilesMock.mockResolvedValueOnce({ ...sent, hasMore: true }).mockResolvedValue(refused);
    const sync = engine({ capture: capture() });
    await sync.start();
    pullMock.mockRejectedValueOnce(new RelayUnreachableError());
    await vi.advanceTimersByTimeAsync(500);
    expect(pullMock).toHaveBeenCalledTimes(3);
    expect(sendLargeFilesMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(sendLargeFilesMock).toHaveBeenCalledTimes(3);
    await sync.stop();
  });

  it.each(["pushRecorded", "drainRecorded"] as const)(
    "resume after %s without making it wait for parts",
    async (method) => {
      sendLargeFilesMock.mockResolvedValueOnce({ ...sent, hasMore: true });
      const sync = engine({ capture: capture() });
      await sync.start();
      await sync[method]();
      expect(sendLargeFilesMock).toHaveBeenCalledTimes(1);
      expect(sync.snapshot()).toMatchObject({ pendingChangeCount: 1, lastSyncedAtMs: null });
      await vi.advanceTimersByTimeAsync(0);
      expect(sendLargeFilesMock).toHaveBeenCalledTimes(2);
      expect(sync.snapshot().pendingChangeCount).toBe(0);
      await sync.stop();
    },
  );

  it("don't hold up work that waits for a pass", async () => {
    sendLargeFilesMock.mockResolvedValue({ ...sent, hasMore: true });
    const sync = engine({ capture: capture() });
    await sync.pushRecorded();
    await sync.drainRecorded();
    await sync.catchUp({ signal: new AbortController().signal });
    expect(pushMock).toHaveBeenCalledTimes(3);
    expect(sendLargeFilesMock).not.toHaveBeenCalled();
    await sync.stop();
  });

  it("wait for the first pull of a joined home", async () => {
    const sync = engine({ capture: capture(), joinBootstrap: true });
    await sync.start();
    expect(pullMock).toHaveBeenCalledTimes(1);
    expect(sendLargeFilesMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(sendLargeFilesMock).toHaveBeenCalledTimes(1);
    await sync.stop();
  });

  it("stay here when the other changes couldn't be sent", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    pushMock.mockRejectedValueOnce(new RelayLimitReachedError());
    const sync = engine({ capture: capture() });
    await sync.start().catch(() => {});
    expect(pullMock).toHaveBeenCalledTimes(1);
    expect(sendLargeFilesMock).not.toHaveBeenCalled();
    await sync.stop();
  });

  it("find out like any upload that this computer's copy is older", async () => {
    sendLargeFilesMock.mockRejectedValueOnce(new RelayOriginDivergedError());
    const sync = engine({ capture: capture() });
    await sync.start();
    expect(recoverMock).toHaveBeenCalledTimes(1);
    expect(sendLargeFilesMock).toHaveBeenCalledTimes(2);
    expect(sync.snapshot().syncFailure).toBeNull();
    await sync.stop();
  });

  it.each([sent, { accepted: false as const }])(
    "respect the new answer after origin recovery ($accepted)",
    async (answer) => {
      pushMock
        .mockResolvedValueOnce({ ...pushed, sharingDeclined: [] })
        .mockRejectedValueOnce(new RelayOriginDivergedError());
      sendLargeFilesMock
        .mockResolvedValueOnce({ ...sent, hasChanges: true, hasMore: true })
        .mockResolvedValueOnce(answer);
      const sync = engine({ capture: capture() });
      await sync.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(recoverMock).toHaveBeenCalledTimes(1);
      expect(sendLargeFilesMock).toHaveBeenCalledTimes(2);
      expect(sync.snapshot().pendingChangeCount).toBe(0);
      await sync.stop();
    },
  );
});

describe("relaySyncEngine", () => {
  it.each([
    { opened: "in this pull", result: { conflictsOpened: 1 } },
    // A page fetched again doesn't count what its first try opened.
    { opened: "by a page's first try", result: { refetched: true } },
  ])("combines canvas layouts with a conflict opened $opened and uploads them", async (page) => {
    const events: string[] = [];
    const local = capture();
    vi.mocked(local.combineCanvasLayouts).mockImplementation(async () => {
      events.push("combine");
      return 1;
    });
    pushMock.mockImplementation(async () => {
      events.push("push");
      return {
        pushed: 0,
        hasMore: false,
        originsPushed: [],
        ownerAdmissionPending: [],
        sharingDeclined: [],
      };
    });
    pullMock.mockImplementationOnce(async () => pullResult({ fetched: 1, ...page.result }));
    const sync = engine({
      capture: local,
      afterSuccessfulPull: async () => void events.push("after pull"),
    });
    await sync.start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() =>
      expect(events).toEqual(["push", "combine", "after pull", "push", "after pull"]),
    );
    // A pass with no conflict to look at does not list them.
    expect(local.combineCanvasLayouts).toHaveBeenCalledTimes(1);
    sync.stop();
  });

  // "Only you" on a comment asks the server only once nothing waits to be sent.
  it("doesn't know that everything was sent until a launch's first pass sent what was left", async () => {
    const left = Promise.withResolvers<void>();
    const answer = { originsPushed: [], ownerAdmissionPending: [], sharingDeclined: [] };
    pushMock.mockImplementationOnce(async () => {
      await left.promise;
      return { pushed: 1, hasMore: false, ...answer };
    });
    const reports: boolean[] = [];
    const sync = engine({
      capture: capture(),
      onChange: () => reports.push(sentEverything(sync.snapshot())),
    });
    expect(sentEverything(undefined)).toBe(false);
    expect(sentEverything(sync.snapshot())).toBe(false);
    const started = sync.start();
    await vi.waitFor(() => expect(pushMock).toHaveBeenCalledOnce());
    expect(sync.snapshot().pendingChangeCount).toBe(0);
    expect(sentEverything(sync.snapshot())).toBe(false);
    left.resolve();
    await started;
    // The window is told, so it asks then.
    expect(reports.at(-1)).toBe(true);
    await sync.stop();
  });

  it("counts a local change until the server has it, and reports that it does", async () => {
    const reports: number[] = [];
    const sync = engine({
      capture: capture(),
      onChange: () => reports.push(sync.snapshot().pendingChangeCount),
    });
    await sync.start();
    const pushes = pushMock.mock.calls.length;
    reports.length = 0;
    sync.queueSync();
    expect(reports).toEqual([1]);
    await vi.advanceTimersByTimeAsync(100);
    expect(pushMock.mock.calls.length).toBeGreaterThan(pushes);
    expect(reports.at(-1)).toBe(0);
    pushMock.mockRejectedValueOnce(new RelayUnreachableError("offline"));
    sync.queueSync();
    await vi.advanceTimersByTimeAsync(100);
    expect(reports.at(-1)).toBeGreaterThan(0);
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

  describe("at a server limit", () => {
    const sent = {
      pushed: 1,
      hasMore: false,
      originsPushed: [],
      ownerAdmissionPending: [],
      sharingDeclined: [],
    };
    const declined = {
      objectId: "obj_1",
      versionId: "main",
      lineagePruned: false,
      headBlobSha256: null,
      path: "a.md",
      constraint: "file-size",
      limitBytes: 1,
      observedBytes: 2,
    };

    it("still receives, keeps the work marked as not sent, and sends it once there is room", async () => {
      const afterSuccessfulPull = vi.fn(async () => undefined);
      const sync = engine({ capture: capture(), afterSuccessfulPull });
      await sync.start();
      afterSuccessfulPull.mockClear();
      pullMock.mockClear();
      pushMock.mockRejectedValue(new RelayLimitReachedError());
      pullMock.mockResolvedValue(pullResult({ fetched: 1, applied: 1, nextCursor: 7 }));
      await sync.retryNow({ countsAsAttempt: true });
      expect(pullMock).toHaveBeenCalledTimes(1);
      expect(sync.snapshot()).toMatchObject({
        pendingChangeCount: 1,
        syncFailure: { cause: "limit-reached", attempts: 1 },
      });
      await sync.retryNow({ countsAsAttempt: true });
      expect(sync.snapshot().syncFailure).toMatchObject({ cause: "limit-reached", attempts: 2 });
      // The follow-up work learns that nothing it uploads would get through.
      expect(afterSuccessfulPull.mock.calls).toEqual([
        [expect.objectContaining({ applied: true, uploadRefused: true, recovered: false })],
        [expect.objectContaining({ applied: true, uploadRefused: true, recovered: false })],
      ]);
      pushMock.mockReset().mockResolvedValue(sent);
      await sync.retryNow({ countsAsAttempt: true });
      expect(afterSuccessfulPull).toHaveBeenLastCalledWith(
        expect.objectContaining({ uploadRefused: false, recovered: true }),
      );
      expect(sync.snapshot()).toMatchObject({ pendingChangeCount: 0, syncFailure: null });
      await sync.stop();
    });

    it("keeps waiting longer between tries while the server stays full", async () => {
      const sync = engine({ capture: capture() });
      await sync.start();
      pushMock.mockReset().mockRejectedValue(new RelayLimitReachedError());
      sync.queueSync();
      await vi.advanceTimersByTimeAsync(100);
      expect(pushMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(500);
      expect(pushMock).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(999);
      expect(pushMock).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(pushMock).toHaveBeenCalledTimes(3);
      await sync.stop();
    });

    it("tells the work after an outage that the server answers, even with no room", async () => {
      const afterSuccessfulPull = vi.fn(async () => undefined);
      const sync = engine({ capture: capture(), afterSuccessfulPull });
      pushMock.mockRejectedValueOnce(new Error("offline"));
      pullMock.mockRejectedValueOnce(new Error("offline"));
      await sync.start().catch(() => undefined);
      pushMock.mockRejectedValue(new RelayLimitReachedError());
      await sync.retryNow({ countsAsAttempt: true });
      expect(afterSuccessfulPull).toHaveBeenLastCalledWith(
        expect.objectContaining({ uploadRefused: true, recovered: true }),
      );
      await sync.stop();
    });

    it("receives when the upload after a new origin is the one refused", async () => {
      const sync = engine({ capture: capture() });
      pushMock
        .mockRejectedValueOnce(new RelayOriginDivergedError())
        .mockRejectedValueOnce(new RelayLimitReachedError());
      await sync.start().catch(() => undefined);
      expect(recoverMock).toHaveBeenCalledTimes(1);
      expect(pullMock).toHaveBeenCalledTimes(1);
      expect(sync.snapshot().syncFailure).toMatchObject({ cause: "limit-reached" });
      await sync.stop();
    });

    it("finishes the pass when a new origin found by the download gets its upload through", async () => {
      const sync = engine({ capture: capture() });
      pushMock.mockRejectedValueOnce(new RelayLimitReachedError()).mockResolvedValueOnce(sent);
      pullMock.mockRejectedValueOnce(new RelayOriginDivergedError());
      await sync.start();
      expect(recoverMock).toHaveBeenCalledTimes(1);
      expect(sendLargeFilesMock).toHaveBeenCalledTimes(1);
      expect(sync.snapshot()).toMatchObject({ pendingChangeCount: 0, syncFailure: null });
      await sync.stop();
    });

    it("keeps files a share could not carry listed until an upload answers", async () => {
      const sync = engine({ capture: capture() });
      pushMock.mockResolvedValueOnce({ ...sent, sharingDeclined: [declined] });
      await sync.start();
      pushMock.mockRejectedValueOnce(new RelayLimitReachedError());
      await sync.retryNow({ countsAsAttempt: true });
      expect(sync.snapshot().sharingDeclined).toEqual([declined]);
      await sync.retryNow({ countsAsAttempt: true });
      expect(sync.snapshot().sharingDeclined).toEqual([]);
      await sync.stop();
    });

    it("names the file a received change waits for", async () => {
      const sync = engine({ capture: capture() });
      const blocked = (reason: "open" | "denied" | "unwritten") =>
        new Error("Could not update plan.md on disk", {
          cause: new VersionFilesError({
            kind: "blocked",
            files: [{ reason, count: 1, files: [{ path: "plan.md" }] }],
          }),
        });
      pullMock.mockRejectedValue(blocked("open"));
      await expect(sync.start()).rejects.toThrow("Could not update plan.md on disk");
      expect(sync.snapshot().syncFailure).toMatchObject({
        cause: "files-blocked",
        detail:
          "dohc could not sync this workspace because another program has plan.md open. Close the file there. dohc will keep trying to sync.",
      });
      pullMock.mockRejectedValue(blocked("denied"));
      await sync.retryNow({ countsAsAttempt: true });
      expect(sync.snapshot().syncFailure).toMatchObject({
        cause: "files-blocked",
        detail:
          "dohc could not sync this workspace because it can't change plan.md. The file or its folder is read-only, or dohc doesn't have permission. Allow changes to it. dohc will keep trying to sync.",
      });
      // Nothing a person can close or allow.
      pullMock.mockRejectedValue(blocked("unwritten"));
      await sync.retryNow({ countsAsAttempt: true });
      expect(sync.snapshot().syncFailure).toMatchObject({
        cause: "unknown",
        detail: "Error: Could not update plan.md on disk",
      });
      await sync.stop();
    });

    it("reports a failed download, and tells whoever waits on the upload about the limit", async () => {
      const sync = engine({ capture: capture() });
      pushMock.mockRejectedValue(new RelayLimitReachedError());
      pullMock.mockRejectedValue(new Error("disk full"));
      await expect(sync.start()).rejects.toBeInstanceOf(RelayLimitReachedError);
      expect(sync.snapshot()).toMatchObject({
        pendingChangeCount: 1,
        syncFailure: { cause: "unknown", detail: "Error: disk full" },
      });
      pullMock.mockRejectedValue(new RelayUnauthorizedError());
      await expect(sync.pushRecorded()).rejects.toBeInstanceOf(RelayUnauthorizedError);
      expect(sync.snapshot().authExpired).toBe(true);
      await sync.stop();
    });

    it("does not download for a move that stopped waiting", async () => {
      const sync = engine({ capture: capture() });
      await sync.start();
      pullMock.mockClear();
      const waiting = new AbortController();
      pushMock.mockImplementationOnce(async () => {
        waiting.abort();
        throw new RelayLimitReachedError();
      });
      await sync.catchUp({ signal: waiting.signal });
      expect(pullMock).not.toHaveBeenCalled();
      expect(sync.snapshot()).toMatchObject({
        pendingChangeCount: 1,
        syncFailure: { cause: "limit-reached" },
      });
      await sync.stop();
    });
  });

  describe("when an upload keeps failing", () => {
    const timedOut = () => new Error("sync.push deadline elapsed");

    it("still receives, reports the upload, and keeps the change marked as not sent", async () => {
      const afterSuccessfulPull = vi.fn(async () => undefined);
      const sync = engine({ capture: capture(), afterSuccessfulPull });
      await sync.start();
      afterSuccessfulPull.mockClear();
      pullMock.mockClear();
      pushMock.mockRejectedValue(timedOut());
      pullMock.mockResolvedValue(pullResult({ fetched: 1, applied: 1, nextCursor: 7 }));
      for (const attempts of [1, 2]) {
        await sync.retryNow({ countsAsAttempt: true });
        expect(pullMock).toHaveBeenCalledTimes(attempts);
        expect(sync.snapshot()).toMatchObject({
          pendingChangeCount: 1,
          syncFailure: { detail: "Error: sync.push deadline elapsed", attempts },
        });
        // Each try ends the same way, so none of them is the server coming back.
        expect(afterSuccessfulPull).toHaveBeenLastCalledWith(
          expect.objectContaining({ applied: true, uploadRefused: true, recovered: false }),
        );
      }
      await sync.stop();
    });

    it("receives when a large upload drops the connection", async () => {
      const sync = engine({ capture: capture() });
      await sync.start();
      pullMock.mockClear();
      pushMock.mockRejectedValueOnce(new RelayUnreachableError());
      await sync.retryNow({ countsAsAttempt: true });
      expect(pullMock).toHaveBeenCalledTimes(1);
      // The download got through, so nobody is told to check the connection.
      expect(sync.snapshot().syncFailure).toMatchObject({ cause: "unknown" });
      await sync.stop();
    });

    it("does not start a download once sync is stopped", async () => {
      const sync = engine({ capture: capture() });
      await sync.start();
      pullMock.mockClear();
      const upload = Promise.withResolvers<never>();
      pushMock.mockReturnValueOnce(upload.promise);
      const pass = sync.retryNow({ countsAsAttempt: true });
      await vi.waitFor(() => expect(pushMock).toHaveBeenCalledTimes(2));
      const stopped = sync.stop();
      upload.reject(timedOut());
      await Promise.all([pass, stopped]);
      expect(pullMock).not.toHaveBeenCalled();
    });

    it("learns nothing about the server from a pass that skipped its download", async () => {
      const afterSuccessfulPull = vi.fn(async () => undefined);
      const sync = engine({ capture: capture(), afterSuccessfulPull });
      await sync.start();
      afterSuccessfulPull.mockClear();
      const waiting = new AbortController();
      pushMock.mockRejectedValue(timedOut());
      pushMock.mockImplementationOnce(async () => {
        waiting.abort();
        throw timedOut();
      });
      await sync.catchUp({ signal: waiting.signal });
      expect(afterSuccessfulPull).not.toHaveBeenCalled();
      // The next download may be the server coming back, so it says so once.
      for (const recovered of [true, false]) {
        await sync.retryNow({ countsAsAttempt: true });
        expect(afterSuccessfulPull).toHaveBeenLastCalledWith(
          expect.objectContaining({ uploadRefused: true, recovered }),
        );
      }
      await sync.stop();
    });

    it("does not call a home with nothing to send unsent while it is offline", async () => {
      const sync = engine({ capture: capture() });
      await sync.start();
      pushMock.mockRejectedValue(new RelayUnreachableError());
      pullMock.mockRejectedValue(new RelayUnreachableError());
      await sync.retryNow({ countsAsAttempt: true });
      expect(sync.snapshot()).toMatchObject({
        pendingChangeCount: 0,
        syncFailure: { cause: "server-unreachable" },
      });
      await sync.stop();
    });

    it("does not count work as unsent when a move stopped waiting before the download", async () => {
      const sync = engine({ capture: capture() });
      await sync.start();
      pullMock.mockClear();
      const waiting = new AbortController();
      pushMock.mockImplementationOnce(async () => {
        waiting.abort();
        throw new RelayUnreachableError();
      });
      await sync.catchUp({ signal: waiting.signal });
      expect(pullMock).not.toHaveBeenCalled();
      expect(sync.snapshot()).toMatchObject({
        pendingChangeCount: 0,
        syncFailure: { cause: "server-unreachable" },
      });
      await sync.stop();
    });

    it("does not send again for a catch-up that was waiting while the upload failed", async () => {
      const sync = engine({ capture: capture() });
      const sent = pushMock.getMockImplementation()!;
      await sync.start();
      pushMock.mockClear();
      pushMock.mockRejectedValue(timedOut());
      const failing = sync.retryNow({ countsAsAttempt: true });
      const { signal } = new AbortController();
      await Promise.all([failing, sync.catchUp({ signal })]);
      expect(pushMock).toHaveBeenCalledOnce();
      expect(sync.snapshot().syncFailure).toMatchObject({ attempts: 1 });

      // One that waited for the pass that recovered runs.
      pushMock.mockClear();
      pushMock.mockImplementation(sent);
      await Promise.all([sync.retryNow({ countsAsAttempt: true }), sync.catchUp({ signal })]);
      expect(pushMock).toHaveBeenCalledTimes(2);
      expect(sync.snapshot().syncFailure).toBeNull();
      await sync.stop();
    });

    it("reports a claim that failed, and does not download without one", async () => {
      const sync = engine({ capture: capture() });
      await sync.start();
      pullMock.mockClear();
      pushMock.mockRejectedValueOnce(new RelayIdentityMissingError());
      claimMock.mockRejectedValueOnce(new RelayUnreachableError());
      await sync.retryNow({ countsAsAttempt: true });
      expect(pullMock).not.toHaveBeenCalled();
      expect(sync.snapshot().syncFailure).toMatchObject({ cause: "server-unreachable" });
      await sync.stop();
    });

    it.each(["EPOCH_SUPERSEDED", "IDENTITY_NOT_RECOGNIZED", "STREAM_IDENTITY_MISMATCH"] as const)(
      "does not download when the server refuses this copy's identity with %s",
      async (code) => {
        const sync = engine({ capture: capture() });
        await sync.start();
        pullMock.mockClear();
        pushMock.mockRejectedValueOnce(
          new DaemonRefusalError({ code, message: "refused", retry: "no" }, null),
        );
        await sync.retryNow({ countsAsAttempt: true });
        expect(pullMock).not.toHaveBeenCalled();
        expect(sync.snapshot().syncFailure).toMatchObject({
          detail: "DaemonRefusalError: refused",
        });
        await sync.stop();
      },
    );

    it("does not download when the server turns this computer away", async () => {
      const sync = engine({ capture: capture() });
      await sync.start();
      pullMock.mockClear();
      pushMock.mockRejectedValueOnce(new RelayUnauthorizedError());
      await sync.retryNow({ countsAsAttempt: true });
      expect(pullMock).not.toHaveBeenCalled();
      expect(sync.snapshot().authExpired).toBe(true);
      await sync.stop();
    });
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

  it("names a server that no longer has the workspace, and keeps trying", async () => {
    const sync = engine({ capture: capture() });
    await sync.start();
    await vi.advanceTimersByTimeAsync(0);
    pushMock.mockRejectedValueOnce(new RelayWorkspaceUnavailableError());
    await sync.retryNow({ countsAsAttempt: true });
    expect(sync.snapshot().syncFailure?.cause).toBe("workspace-unavailable");
    await vi.advanceTimersByTimeAsync(2000);
    expect(sync.snapshot().syncFailure).toBeNull();
    await sync.stop();
  });

  it("says the same when it has to claim again first, and never claims meanwhile", async () => {
    const sync = engine({ capture: capture() });
    await sync.start();
    await vi.advanceTimersByTimeAsync(0);
    pushMock.mockRejectedValueOnce(new RelayIdentityMissingError());
    claimMock.mockRejectedValueOnce(new RelayWorkspaceUnavailableError());
    await sync.retryNow({ countsAsAttempt: true });
    expect(sync.snapshot().syncFailure?.cause).toBe("workspace-unavailable");
    await vi.advanceTimersByTimeAsync(2000);
    expect(sync.snapshot().syncFailure).toBeNull();
    await sync.stop();
  });

  it("does not blame the server when this computer's own workspace was closed", async () => {
    const sync = engine({ capture: capture() });
    await sync.start();
    await vi.advanceTimersByTimeAsync(0);
    pushMock.mockRejectedValueOnce(
      new RelayWorkspaceUnavailableError(undefined, { answered: false }),
    );
    await sync.retryNow({ countsAsAttempt: true });
    expect(sync.snapshot().syncFailure?.cause).toBe("unknown");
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

    it("keeps a reopened backlog pending until the last push, even without a new edit", async () => {
      const sync = engine({ capture: capture() });
      pushMock.mockResolvedValueOnce(more);
      await sync.start();
      expect(sync.snapshot().pendingChangeCount).toBeGreaterThan(0);
      await vi.advanceTimersToNextTimerAsync();
      expect(sync.snapshot().pendingChangeCount).toBe(0);
      await sync.stop();
    });

    it("counts the changes a backlog has sent, and drops the count once it is empty", async () => {
      const onChange = vi.fn();
      const sync = engine({ capture: capture(), onChange });
      const second = Promise.withResolvers<typeof more>();
      const last = Promise.withResolvers<typeof more>();
      pushMock
        .mockResolvedValueOnce(more)
        .mockReturnValueOnce(second.promise)
        .mockReturnValueOnce(last.promise);
      await sync.start();
      expect(sync.snapshot().uploadedChangeCount).toBe(500);
      expect(sync.snapshot().lastSyncedAtMs).toBeNull();
      expect(onChange).toHaveBeenCalled();
      await vi.advanceTimersToNextTimerAsync();
      second.resolve({ ...more, pushed: 320 });
      await vi.advanceTimersByTimeAsync(0);
      expect(sync.snapshot().uploadedChangeCount).toBe(820);
      last.resolve({ ...more, pushed: 7, hasMore: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(sync.snapshot().uploadedChangeCount).toBeUndefined();
      expect(sync.snapshot().lastSyncedAtMs).toBe(12345);
      await sync.stop();
    });

    it("waits for a file that takes many pushes, receives meanwhile, and keeps what is known", async () => {
      const sending = { ...more, pushed: 0, fileSending: true as const };
      const declined = { versionId: "main", objectId: "big", path: "big.md" };
      const sync = engine({ capture: capture() });
      pushMock.mockResolvedValueOnce({
        ...more,
        sharingDeclined: [declined] as unknown as (typeof more)["sharingDeclined"],
      });
      await sync.start();
      pullMock.mockClear();
      for (let push = 0; push < 12; push += 1) pushMock.mockResolvedValueOnce(sending);
      const received = vi.fn(async () => {
        expect(sync.snapshot().uploadedChangeCount).toBe(500);
        return pullResult();
      });
      for (let pull = 0; pull < 12; pull += 1) pullMock.mockImplementationOnce(received);
      const drained = sync.drainRecorded();
      while (received.mock.calls.length < 12) {
        expect(sync.snapshot().sharingDeclined).toEqual([declined]);
        await vi.advanceTimersByTimeAsync(0);
      }
      await drained;
      expect(sync.snapshot()).toMatchObject({ pendingChangeCount: 0, sharingDeclined: [] });
      expect(sync.snapshot().syncFailure).toBeNull();
      await sync.stop();
    });

    it("is not synced while a file is on its way, though the push before it left nothing", async () => {
      const sync = engine({ capture: capture() });
      pushMock.mockResolvedValueOnce({ ...more, pushed: 7, hasMore: false });
      await sync.start();
      const synced = sync.snapshot().lastSyncedAtMs;
      expect(synced).not.toBeNull();
      pushMock.mockClear();
      const last = Promise.withResolvers<typeof more>();
      pushMock
        .mockResolvedValueOnce({ ...more, pushed: 0, fileSending: true })
        .mockReturnValueOnce(last.promise);
      let drained = false;
      const draining = sync.drainRecorded().then(() => {
        drained = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(pushMock).toHaveBeenCalledTimes(2);
      expect(drained).toBe(false);
      expect(sync.snapshot().pendingChangeCount).toBeGreaterThan(0);
      last.resolve({ ...more, pushed: 1, hasMore: false });
      await draining;
      expect(sync.snapshot().pendingChangeCount).toBe(0);
      await sync.stop();
    });

    it("drops what a push said has cleared, though a later one in the same pass waits for a file", async () => {
      const operations = mockOperations();
      let filesArrive = false;
      const sync = engine({
        capture: capture(),
        operations: {
          ...operations,
          pull: async (runBatch, filesArriving) => {
            if (filesArrive) await filesArriving();
            return await operations.pull(runBatch, filesArriving);
          },
        },
      });
      const held = {
        versionId: "main",
        objectId: "doc",
        path: "doc.md",
        historyHeld: false,
      } as unknown as PushWorkspaceToRelayResult["ownerAdmissionPending"][number];
      const declined = {
        versionId: "main",
        objectId: "big",
        path: "big.md",
      } as unknown as PushWorkspaceToRelayResult["sharingDeclined"][number];
      pushMock.mockResolvedValueOnce({
        ...more,
        hasMore: false,
        ownerAdmissionPending: [held],
        sharingDeclined: [declined],
      });
      await sync.start();
      expect(sync.snapshot().sharingDeclined).toEqual([declined]);
      expect(sync.snapshot().ownerAdmissionPending).toEqual([held]);
      pushMock
        .mockResolvedValueOnce(more)
        .mockResolvedValueOnce({ ...more, pushed: 0, fileSending: true });
      filesArrive = true;
      await sync.retryNow({ countsAsAttempt: true });
      expect(sync.snapshot().sharingDeclined).toEqual([]);
      expect(sync.snapshot().ownerAdmissionPending).toEqual([]);
      await sync.stop();
    });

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

  // A joining machine must never append ops to the
  // relay before its first successful pull — pushing first could seed
  // boilerplate into the remote workspace or mint conflicts against it.
  describe("while large files take several fetches to arrive", () => {
    it.each([false, true])(
      "sends edits made meanwhile and counts them after every sender has run, large files=%s",
      async (large) => {
        const operations = mockOperations();
        if (!large) delete operations.sendLargeFiles;
        let first = true;
        const sync = engine({
          capture: capture(),
          operations: {
            ...operations,
            pull: async (runBatch, filesArriving) => {
              if (first) {
                first = false;
                sync.queueSync();
                expect(sync.snapshot().pendingChangeCount).toBe(1);
                await filesArriving();
                expect(pushMock).toHaveBeenCalledTimes(2);
              }
              return await operations.pull(runBatch, filesArriving);
            },
          },
        });
        await sync.start();
        if (large) {
          expect(sync.snapshot()).toMatchObject({ pendingChangeCount: 1, lastSyncedAtMs: null });
          expect(sendLargeFilesMock).toHaveBeenCalledTimes(1);
          await vi.advanceTimersByTimeAsync(100);
          expect(sendLargeFilesMock).toHaveBeenCalledTimes(2);
        }
        expect(sync.snapshot()).toMatchObject({ pendingChangeCount: 0, syncFailure: null });
        await sync.stop();
      },
    );

    it("doesn't repeat an upload that failed, and still receives the files", async () => {
      const operations = mockOperations();
      const sync = engine({
        capture: capture(),
        operations: {
          ...operations,
          pull: async (runBatch, filesArriving) => {
            for (let fetch = 0; fetch < 3; fetch += 1) await filesArriving();
            return await operations.pull(runBatch, filesArriving);
          },
        },
      });
      pushMock
        .mockResolvedValueOnce({
          pushed: 0,
          hasMore: false,
          originsPushed: [],
          ownerAdmissionPending: [],
          sharingDeclined: [],
        })
        .mockRejectedValue(new Error("The upload took too long."));
      await sync.start().catch(() => undefined);
      expect(pushMock).toHaveBeenCalledTimes(2);
      expect(pullMock).toHaveBeenCalledTimes(1);
      expect(sync.snapshot().syncFailure).not.toBeNull();
      await sync.stop();
    });

    it("sends nothing before a joined workspace has its first pull", async () => {
      const operations = mockOperations();
      const sync = createRelaySyncEngine({
        rootDir: "/tmp/workspace",
        relay: { baseUrl: "http://relay.test", token: "token" },
        operations: {
          ...operations,
          pull: async (runBatch, filesArriving) => {
            await filesArriving();
            return await operations.pull(runBatch, filesArriving);
          },
        },
        capture: capture(),
        onChange: vi.fn(),
        joinBootstrap: true,
        nowMs: () => 12345,
      });
      await sync.start();
      expect(pullMock).toHaveBeenCalledTimes(1);
      expect(pushMock).not.toHaveBeenCalled();
      await sync.stop();
    });

    it("counts everything a pass sent, so a drain doesn't take it for a stuck one", async () => {
      const operations = mockOperations();
      const sync = engine({
        capture: capture(),
        operations: {
          ...operations,
          pull: async (runBatch, filesArriving) => {
            await filesArriving();
            return await operations.pull(runBatch, filesArriving);
          },
        },
      });
      await sync.start();
      const sent = {
        hasMore: true,
        originsPushed: [],
        ownerAdmissionPending: [],
        sharingDeclined: [],
      };
      for (let pass = 0; pass < 8; pass += 1)
        pushMock
          .mockResolvedValueOnce({ ...sent, pushed: 1 })
          .mockResolvedValueOnce({ ...sent, pushed: 0 });
      await sync.drainRecorded();
      await sync.stop();
    });

    it.each([0, 1])("ends once a move stopped waiting, after writing %i pages", async (pages) => {
      const operations = mockOperations();
      const onChange = vi.fn();
      let move = new AbortController();
      const sync = engine({
        capture: capture(),
        onChange,
        operations: {
          ...operations,
          pull: async (runBatch, filesArriving) => {
            for (let page = 0; page < pages; page += 1)
              await runBatch(async (materializePage) => {
                await materializePage([]);
                return pullResult();
              });
            move.abort();
            await filesArriving();
            return await operations.pull(runBatch, filesArriving);
          },
        },
      });
      await sync.start();
      pullMock.mockClear();
      onChange.mockClear();
      move = new AbortController();
      await sync.catchUp({ signal: move.signal });
      expect(pullMock).not.toHaveBeenCalled();
      expect(onChange.mock.calls.map(([change]) => change.files)).toEqual(pages ? [true] : []);
      expect(sync.snapshot().syncFailure).toBeNull();
      await sync.stop();
    });

    it.each(["sync", "a move"])(
      "fetches no more once %s stopped during an upload that then failed",
      async (what) => {
        const operations = mockOperations();
        const move = new AbortController();
        const uploading = Promise.withResolvers<void>();
        const failed = Promise.withResolvers<never>();
        let started = false;
        let arriving = false;
        const sync = engine({
          capture: capture(),
          operations: {
            ...operations,
            push: async () => {
              if (!arriving) return await operations.push();
              uploading.resolve();
              return await failed.promise;
            },
            pull: async (runBatch, filesArriving) => {
              arriving = started;
              if (arriving) await filesArriving();
              return await operations.pull(runBatch, filesArriving);
            },
          },
        });
        await sync.start();
        pullMock.mockClear();
        started = true;
        const pass = sync.catchUp({ signal: move.signal }).catch(() => undefined);
        await uploading.promise;
        const stopped = what === "sync" ? sync.stop() : move.abort();
        failed.reject(new Error("The upload took too long."));
        await Promise.all([pass, stopped]);
        expect(pullMock).not.toHaveBeenCalled();
        expect(sync.snapshot().syncFailure === null).toBe(what === "sync");
        await sync.stop();
      },
    );

    it("ends at the next fetch once sync stopped, and reports no failure", async () => {
      const operations = mockOperations();
      const between = Promise.withResolvers<void>();
      const sync = engine({
        capture: capture(),
        operations: {
          ...operations,
          pull: async (runBatch, filesArriving) => {
            await between.promise;
            await filesArriving();
            return await operations.pull(runBatch, filesArriving);
          },
        },
      });
      const started = sync.start().catch(() => undefined);
      const stopped = sync.stop();
      between.resolve();
      await Promise.all([started, stopped]);
      expect(pullMock).not.toHaveBeenCalled();
      expect(sync.snapshot().syncFailure).toBeNull();
    });
  });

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

  it("keeps a private Room's sharing known through a sync, and lists again once a pull applies changes", async () => {
    const store = createRegistryStore(
      join(await createTestScratch("dohc-relay-roster-"), "workspaces.json"),
    );
    store.register({
      workspaceId: "w",
      rootPath: "/tmp/workspace",
      kind: "personal",
      mode: "local-first",
      remote: { ownerUserId: "owner", serverUrl: "https://relay.test" },
    });
    const listRoster = vi.fn(async (): Promise<RosterAnswer> => ({
      kind: "answered",
      listing: { grants: [], links: [], formerGrants: [], endedGrants: [] },
    }));
    const rosters = createShareRosters({
      findWorkspace: store.find,
      saveRoster: store.setShareRoster,
      markRosterPulled: store.markShareRosterPulled,
      listRoster,
      localUserId: async () => null,
      localPersonId: async () => null,
      syncHistory: async () => "never-synced",
      logError: vi.fn(),
    });
    await rosters.requestRefresh("w");
    // As main wires them.
    const sync = engine({
      capture: capture(),
      pullStarting: () => rosters.pullStarting("w"),
      afterSuccessfulPull: async ({ recovered, applied }) =>
        void rosters.pulled("w", recovered, applied),
    });
    await sync.start();
    await vi.advanceTimersByTimeAsync(1_000);
    const pulls = pullMock.mock.calls.length;
    sync.queueSync();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pullMock).toHaveBeenCalledTimes(pulls + 1);
    expect(rosters.observation("w").freshness).toBe("fresh");
    expect(listRoster).toHaveBeenCalledTimes(1);
    pullMock.mockImplementationOnce(async () => pullResult({ fetched: 1, applied: 1 }));
    sync.queueSync();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(listRoster).toHaveBeenCalledTimes(2);
    expect(rosters.observation("w").freshness).toBe("fresh");
    await sync.stop();
  });

  it("says files may have changed only for a pass that could have changed them", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const onChange = vi.fn<(change: { files: boolean }) => void>();
    const cap = capture();
    const sync = engine({ capture: cap, onChange });
    await sync.start();
    const save = async () => {
      onChange.mockClear();
      sync.queueSync();
      await vi.advanceTimersByTimeAsync(200);
      return onChange.mock.calls.map(([change]) => change.files);
    };
    // Queued, started, ended: this computer's own save only moves the status.
    expect(await save()).toEqual([false, false, false]);

    pullMock.mockResolvedValueOnce(pullResult({ fetched: 1, applied: 1 }));
    expect(await save()).toEqual([false, false, true]);
    // A version held behind an open conflict changes what the review shows.
    pullMock.mockResolvedValueOnce(pullResult({ fetched: 1 }));
    expect(await save()).toEqual([false, false, true]);
    vi.mocked(cap.countOpenConflicts).mockResolvedValue(1);
    expect(await save()).toEqual([false, false, true]);
    expect(await save()).toEqual([false, false, false]);
    // Combining a canvas writes its layout, even when as many conflicts stay open.
    vi.mocked(cap.combineCanvasLayouts).mockResolvedValueOnce(1);
    expect((await save()).slice(0, 3)).toEqual([false, false, true]);
    vi.mocked(cap.combineCanvasLayouts).mockRejectedValueOnce(new Error("cut off"));
    expect(await save()).toEqual([false, false, true]);
    vi.mocked(cap.countOpenConflicts).mockResolvedValue(0);
    // Back to none.
    expect(await save()).toEqual([false, false, true]);
    pushMock.mockRejectedValueOnce(new RelayOriginDivergedError());
    expect(await save()).toEqual([false, false, true]);

    // Held work and a retried page write files while every fetched op counts as skipped.
    const late = {
      versionId: "v",
      path: "Notes/late.md",
      operation: "write",
      contentKind: "text",
    } as const;
    const lateWrite = pullResult({ fetched: 1, skipped: 1, fastForwardedPaths: [late] });
    pullMock.mockResolvedValueOnce(lateWrite);
    expect(await save()).toEqual([false, false, true]);
    // A quiet pull says so too, and one that only skipped says nothing.
    const quietPull = async (signal = new AbortController().signal) => {
      onChange.mockClear();
      await sync.catchUp({ signal });
      return onChange.mock.calls.map(([change]) => change.files);
    };
    pullMock.mockResolvedValueOnce(lateWrite);
    expect(await quietPull()).toEqual([true]);
    pullMock.mockResolvedValueOnce(pullResult({ fetched: 1, skipped: 1, conflictsOpened: 1 }));
    expect(await quietPull()).toEqual([true]);
    pullMock.mockResolvedValueOnce(pullResult({ fetched: 1, skipped: 1, refetched: true }));
    expect(await quietPull()).toEqual([true]);
    pullMock.mockResolvedValueOnce(pullResult({ fetched: 1, skipped: 1 }));
    expect(await quietPull()).toEqual([]);

    // Recovering the origin can open conflicts before the pass gives up its pull.
    for (const diverged of [pushMock, pullMock]) {
      const move = new AbortController();
      diverged.mockRejectedValueOnce(new RelayOriginDivergedError());
      recoverMock.mockImplementationOnce(async () => {
        move.abort();
        return {
          oldOriginId: "origin_old",
          newOriginId: "origin_new",
          sharedPrefixLength: 0,
          preservedOps: 0,
        };
      });
      expect(await quietPull(move.signal)).toEqual([true]);
    }

    // The pull can fail after it wrote some of its pages.
    pullMock.mockRejectedValueOnce(new Error("cut off"));
    expect((await save()).at(-1)).toBe(true);
    await sync.stop();
    errorSpy.mockRestore();
  });

  // The first try can apply a page and then fail. The page then comes back
  // all skipped, and what waits for its changes must still hear of them.
  it("reports changes from a page that was fetched again", async () => {
    const heard: boolean[] = [];
    const sync = engine({
      capture: capture(),
      afterSuccessfulPull: async ({ applied }) => void heard.push(applied),
    });
    await sync.start();
    heard.length = 0;
    pullMock.mockImplementationOnce(async () =>
      pullResult({ fetched: 1, skipped: 1, refetched: true }),
    );
    await sync.retryNow({ countsAsAttempt: true });
    await sync.retryNow({ countsAsAttempt: true });
    expect(heard).toEqual([true, false]);
    await sync.stop();
  });

  describe("a long outage", () => {
    beforeEach(() => {
      vi.spyOn(console, "error").mockImplementation(() => {});
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });
    const TEN_MINUTES = 10 * 60_000;
    // Between two of the longest waits, so an early try is the new limit and not chance.
    const OUTAGE = 11 * 60_000;
    // The app's own waits, not the short ones the other tests pass.
    const start = async (
      waitForChange?: (since: number, signal: AbortSignal) => Promise<RelayLogChange>,
    ) => {
      const sync = createRelaySyncEngine({
        rootDir: "/tmp/workspace",
        relay: { baseUrl: "http://relay.test", token: "token" },
        capture: capture(),
        onChange: vi.fn(),
        operations: mockOperations(),
        ...(waitForChange ? { waitForChange } : {}),
      });
      await sync.start();
      return sync;
    };

    it("syncs within 30 seconds of the server's return", async () => {
      const sync = await start();
      const push = pushMock.getMockImplementation()!;
      const pull = pullMock.getMockImplementation()!;
      pushMock.mockRejectedValue(new RelayUnreachableError());
      pullMock.mockRejectedValue(new RelayUnreachableError());
      await sync.retryNow({ countsAsAttempt: true });
      await vi.advanceTimersByTimeAsync(OUTAGE);
      expect(sync.snapshot().syncFailure?.cause).toBe("server-unreachable");
      pushMock.mockImplementation(push);
      pullMock.mockImplementation(pull);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sync.snapshot().syncFailure).toBeNull();
      await sync.stop();
    });

    it("tries every 30 seconds while the server is away, and no more often", async () => {
      const sync = await start();
      pullMock.mockRejectedValue(new RelayUnreachableError());
      await sync.retryNow({ countsAsAttempt: true });
      await vi.advanceTimersByTimeAsync(TEN_MINUTES);
      const tried = pullMock.mock.calls.length;
      await vi.advanceTimersByTimeAsync(TEN_MINUTES);
      expect(pullMock.mock.calls.length - tried).toBe(20);
      await sync.stop();
    });

    it("limits only the waits for a server that is away", async () => {
      const sync = await start();
      const failWith = async (error: Error, cause: string) => {
        pullMock.mockRejectedValue(error);
        for (let second = 0; second <= 300; second++) {
          if (sync.snapshot().syncFailure?.cause === cause) return;
          await vi.advanceTimersByTimeAsync(1_000);
        }
        throw new Error(`Never failed with ${cause}.`);
      };
      const triesIn = async (ms: number) => {
        const tried = pullMock.mock.calls.length;
        await vi.advanceTimersByTimeAsync(ms);
        return pullMock.mock.calls.length - tried;
      };
      pullMock.mockRejectedValue(new RelayBusyError());
      await sync.retryNow({ countsAsAttempt: true });
      await vi.advanceTimersByTimeAsync(TEN_MINUTES);
      expect(await triesIn(TEN_MINUTES)).toBe(2);
      // The first try that can't reach it already gets the short wait.
      await failWith(new RelayUnreachableError(), "server-unreachable");
      expect(await triesIn(30_000)).toBe(1);
      // A server that is back but busy gets the long one again.
      await failWith(new RelayBusyError(), "server-busy");
      expect(await triesIn(4 * 60_000)).toBe(0);
      await sync.stop();
    });

    it("doesn't keep a busy server's long wait once a retry can't reach it", async () => {
      const sync = await start();
      pullMock.mockRejectedValue(new RelayBusyError());
      await sync.retryNow({ countsAsAttempt: true });
      await vi.advanceTimersByTimeAsync(OUTAGE);
      pullMock.mockRejectedValue(new RelayUnreachableError());
      await sync.retryNow({ countsAsAttempt: true });
      const tried = pullMock.mock.calls.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(pullMock.mock.calls.length - tried).toBe(1);
      await sync.stop();
    });

    it("doesn't keep a refused read's long wait once reconnecting can't reach the server", async () => {
      let error: Error = Object.assign(new Error("busy"), { status: 503, away: false });
      const waiting = vi.fn(async (): Promise<RelayLogChange> => {
        throw error;
      });
      const sync = await start(waiting);
      await vi.advanceTimersByTimeAsync(OUTAGE);
      error = new TypeError("fetch failed");
      waiting.mockClear();
      await sync.reconnect();
      await vi.advanceTimersByTimeAsync(0);
      expect(waiting).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(waiting).toHaveBeenCalledTimes(2);
      await sync.stop();
    });

    it("knows a gateway's answer while it claims the workspace again", async () => {
      const sync = await start();
      pushMock.mockRejectedValue(new RelayIdentityMissingError());
      claimMock.mockImplementation(() =>
        assertServerKeepsWorkspace((signal) =>
          probeRelayWorkspace({
            workspaceId: "ws",
            relay: {
              baseUrl: "http://relay.test",
              token: "token",
              fetch: async () => new Response(null, { status: 503 }),
            },
            signal,
          }),
        ),
      );
      await sync.retryNow({ countsAsAttempt: true });
      expect(sync.snapshot().syncFailure?.cause).toBe("server-unreachable");
      await sync.stop();
    });

    // The server knew the workspace before it went away, so the held read itself gets the answer.
    const answering = (held: () => Promise<Response>) =>
      createRelayLogWait({
        workspaceId: "ws",
        relay: {
          baseUrl: "http://relay.test",
          token: "token",
          fetch: (async (url: string) =>
            url.includes("/bootstrap")
              ? Response.json({
                  ok: true,
                  hasContent: true,
                  replicationEpoch: null,
                  streamIdentity: null,
                })
              : held()) as unknown as typeof fetch,
        },
      });
    it.each([
      ["nothing answers", answering(() => Promise.reject(new TypeError("fetch failed"))), 20],
      [
        "nothing answers in time",
        () => Promise.reject(new DOMException("The operation timed out.", "TimeoutError")),
        20,
      ],
      [
        "a gateway answers for it",
        answering(async () => new Response("<h1>Unavailable</h1>", { status: 503 })),
        20,
      ],
      [
        "it answers that it is busy",
        answering(async () => Response.json({ ok: false, code: "server_busy" }, { status: 503 })),
        2,
      ],
    ])("waits for changes again soon only when it is away: %s", async (_case, wait, reads) => {
      const waiting = vi.fn((since: number, signal: AbortSignal) => wait(since, signal));
      const sync = await start(waiting);
      await vi.advanceTimersByTimeAsync(TEN_MINUTES);
      waiting.mockClear();
      await vi.advanceTimersByTimeAsync(TEN_MINUTES);
      expect(waiting).toHaveBeenCalledTimes(reads);
      await sync.stop();
    });
  });

  describe("receiving again after an outage nobody edited through", () => {
    beforeEach(() => {
      vi.spyOn(console, "error").mockImplementation(() => {});
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });

    // Fails held reads until the wait on the relay backs off for its longest.
    async function outage(waits: ReturnType<typeof relayWaits>) {
      for (const backoffMs of [500, 1000, 2000]) {
        waits.fail(new Error("fetch failed"));
        await vi.advanceTimersByTimeAsync(backoffMs);
      }
      waits.fail(new Error("fetch failed"));
      await vi.advanceTimersByTimeAsync(0);
    }

    it("asks the relay at once on reconnecting, and pulls only when something changed", async () => {
      const waits = relayWaits();
      const sync = engine({ capture: capture(), waitForChange: waits.wait });
      await sync.start();
      await vi.advanceTimersByTimeAsync(0);
      await outage(waits);
      const reads = waits.sinces().length;
      // The status never showed this outage.
      expect(sync.snapshot().syncFailure).toBeNull();

      await sync.reconnect();
      await vi.advanceTimersByTimeAsync(0);
      expect(waits.sinces()).toHaveLength(reads + 1);
      expect(pullMock).toHaveBeenCalledTimes(1);

      waits.answer(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(pullMock).toHaveBeenCalledTimes(2);
      await sync.stop();
    });

    it("replaces a held read whose connection may have died in a sleep", async () => {
      const waits = relayWaits();
      const sync = engine({ capture: capture(), waitForChange: waits.wait });
      await sync.start();
      await vi.advanceTimersByTimeAsync(0);

      await sync.reconnect();
      await vi.advanceTimersByTimeAsync(0);
      expect(waits.read(0).signal.aborted).toBe(true);
      expect(waits.sinces()).toEqual([0, 0]);
      expect(pullMock).toHaveBeenCalledTimes(1);
      await sync.stop();
    });

    it("waits on the relay again once a failed sync recovers with nothing new", async () => {
      const waits = relayWaits();
      const sync = engine({ capture: capture(), waitForChange: waits.wait });
      await sync.start();
      await vi.advanceTimersByTimeAsync(0);
      await outage(waits);
      pushMock.mockRejectedValueOnce(new Error("fetch failed"));
      await sync.retryNow({ countsAsAttempt: false });
      expect(sync.snapshot().syncFailure).not.toBeNull();
      const reads = waits.sinces().length;

      await sync.reconnect();
      await vi.advanceTimersByTimeAsync(0);
      expect(sync.snapshot().syncFailure).toBeNull();
      expect(waits.sinces()).toHaveLength(reads + 1);
      expect(waits.current()!.signal.aborted).toBe(false);
      await sync.stop();
    });

    it.each([
      ["replaces the held read a recovered sync left alone", 0],
      ["keeps the read a recovered sync started past a new cursor", 7],
    ])("%s", async (_name, nextCursor) => {
      const waits = relayWaits();
      const sync = engine({ capture: capture(), waitForChange: waits.wait });
      await sync.start();
      await vi.advanceTimersByTimeAsync(0);
      pushMock.mockRejectedValueOnce(new Error("fetch failed"));
      await sync.retryNow({ countsAsAttempt: false });
      expect(sync.snapshot().syncFailure).not.toBeNull();
      expect(waits.read(0).signal.aborted).toBe(false);

      pullMock.mockImplementation(async () => ({ ...pullResult(), nextCursor }));
      await sync.reconnect();
      await vi.advanceTimersByTimeAsync(0);
      expect(waits.read(0).signal.aborted).toBe(true);
      expect(waits.sinces()).toEqual([0, nextCursor]);
      expect(waits.read(1).signal.aborted).toBe(false);
      await sync.stop();
    });

    it("spends one pass and no read on each reconnect while a failed sync keeps failing", async () => {
      const waits = relayWaits();
      const sync = engine({ capture: capture(), waitForChange: waits.wait });
      await sync.start();
      await vi.advanceTimersByTimeAsync(0);
      pushMock.mockRejectedValue(new Error("fetch failed"));
      pullMock.mockRejectedValue(new Error("fetch failed"));
      await sync.retryNow({ countsAsAttempt: true });
      const attempts = sync.snapshot().syncFailure!.attempts;
      const pushes = pushMock.mock.calls.length;
      const reads = waits.sinces().length;

      for (const passes of [1, 2, 3]) {
        await sync.reconnect();
        await vi.advanceTimersByTimeAsync(0);
        expect(pushMock).toHaveBeenCalledTimes(pushes + passes);
      }
      expect(waits.sinces()).toHaveLength(reads);
      expect(sync.snapshot().syncFailure!.attempts).toBe(attempts);
      await sync.stop();
    });

    it("keeps backing off when a recovered sync did not move past a reported change", async () => {
      const waits = relayWaits();
      const sync = engine({ capture: capture(), waitForChange: waits.wait });
      await sync.start();
      await vi.advanceTimersByTimeAsync(0);
      pushMock.mockRejectedValueOnce(new Error("fetch failed"));
      await sync.retryNow({ countsAsAttempt: false });
      waits.answer(true);
      await vi.advanceTimersByTimeAsync(0);
      const pulls = pullMock.mock.calls.length;

      await sync.reconnect();
      await vi.advanceTimersByTimeAsync(499);
      expect(sync.snapshot().syncFailure).toBeNull();
      expect(pullMock).toHaveBeenCalledTimes(pulls + 1);
      expect(waits.sinces()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(waits.sinces()).toHaveLength(2);
      await sync.stop();
    });

    it("does not lengthen the retry delay for a reconnect that fails", async () => {
      const waits = relayWaits();
      const sync = engine({ capture: capture(), waitForChange: waits.wait });
      await sync.start();
      await vi.advanceTimersByTimeAsync(0);
      // Due in 500 ms, then 1,000 ms after that one fails.
      waits.fail(new Error("fetch failed"));
      await vi.advanceTimersByTimeAsync(100);
      await sync.reconnect();
      await vi.advanceTimersByTimeAsync(0);
      waits.fail(new Error("fetch failed"));
      await vi.advanceTimersByTimeAsync(399);
      expect(waits.sinces()).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(waits.sinces()).toHaveLength(3);

      waits.fail(new Error("fetch failed"));
      await vi.advanceTimersByTimeAsync(999);
      expect(waits.sinces()).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(waits.sinces()).toHaveLength(4);
      await sync.stop();
    });

    it("lets a reconnect that outlasts the scheduled read take its place", async () => {
      const waits = relayWaits();
      const sync = engine({ capture: capture(), waitForChange: waits.wait });
      await sync.start();
      await vi.advanceTimersByTimeAsync(0);
      waits.fail(new Error("fetch failed"));
      await vi.advanceTimersByTimeAsync(400);
      await sync.reconnect();
      await vi.advanceTimersByTimeAsync(200);
      expect(waits.sinces()).toHaveLength(2);

      // Without the reconnect, the read due at 500 ms would have failed and
      // left the same 1,000 ms delay, and 2,000 ms after that.
      waits.fail(new Error("fetch failed"));
      await vi.advanceTimersByTimeAsync(999);
      expect(waits.sinces()).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(waits.sinces()).toHaveLength(3);
      waits.fail(new Error("fetch failed"));
      await vi.advanceTimersByTimeAsync(1999);
      expect(waits.sinces()).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(waits.sinces()).toHaveLength(4);
      await sync.stop();
    });

    it("forgets the old deadline once a reconnect gets an answer", async () => {
      const waits = relayWaits();
      const sync = engine({ capture: capture(), waitForChange: waits.wait });
      await sync.start();
      await vi.advanceTimersByTimeAsync(0);
      // The next read is due 2,000 ms from here.
      await outage(waits);
      await sync.reconnect();
      await vi.advanceTimersByTimeAsync(0);
      waits.answer(false);
      await vi.advanceTimersByTimeAsync(0);
      const reads = waits.sinces().length;

      waits.fail(new Error("fetch failed"));
      await vi.advanceTimersByTimeAsync(499);
      expect(waits.sinces()).toHaveLength(reads);
      await vi.advanceTimersByTimeAsync(1);
      expect(waits.sinces()).toHaveLength(reads + 1);
      await sync.stop();
    });

    it("leaves a running read and a stuck wait alone when a recovered sync finds nothing", async () => {
      const waits = relayWaits();
      const sync = engine({ capture: capture(), waitForChange: waits.wait });
      const failAndRecover = async () => {
        pushMock.mockRejectedValueOnce(new Error("fetch failed"));
        await sync.retryNow({ countsAsAttempt: false });
        expect(sync.snapshot().syncFailure).not.toBeNull();
        await sync.retryNow({ countsAsAttempt: false });
        expect(sync.snapshot().syncFailure).toBeNull();
      };
      await sync.start();
      await vi.advanceTimersByTimeAsync(0);
      // A retry read runs while the pull ends.
      waits.fail(new Error("fetch failed"));
      await vi.advanceTimersByTimeAsync(500);
      expect(waits.sinces()).toHaveLength(2);
      await failAndRecover();
      await vi.advanceTimersByTimeAsync(0);
      expect(waits.read(1).signal.aborted).toBe(false);
      expect(waits.sinces()).toHaveLength(2);

      waits.answer(true);
      await vi.advanceTimersByTimeAsync(0);
      await failAndRecover();
      await vi.advanceTimersByTimeAsync(499);
      expect(waits.sinces()).toHaveLength(2);
      await sync.stop();
    });

    it("spends one read on each reconnect while the outage lasts, and keeps its next retry", async () => {
      const waits = relayWaits();
      const sync = engine({ capture: capture(), waitForChange: waits.wait });
      await sync.start();
      await vi.advanceTimersByTimeAsync(0);
      // The next read is due 2,000 ms from here.
      await outage(waits);
      const reads = waits.sinces().length;

      for (const probes of [1, 2, 3]) {
        await vi.advanceTimersByTimeAsync(500);
        await sync.reconnect();
        await vi.advanceTimersByTimeAsync(0);
        expect(waits.sinces()).toHaveLength(reads + probes);
        waits.fail(new Error("fetch failed"));
        await vi.advanceTimersByTimeAsync(0);
      }
      await vi.advanceTimersByTimeAsync(499);
      expect(waits.sinces()).toHaveLength(reads + 3);
      await vi.advanceTimersByTimeAsync(1);
      expect(waits.sinces()).toHaveLength(reads + 4);

      // The delay is still the longest one.
      waits.fail(new Error("fetch failed"));
      await vi.advanceTimersByTimeAsync(1999);
      expect(waits.sinces()).toHaveLength(reads + 4);
      await vi.advanceTimersByTimeAsync(1);
      expect(waits.sinces()).toHaveLength(reads + 5);
      expect(pullMock).toHaveBeenCalledTimes(1);
      await sync.stop();
    });

    it("retries soon after a computer that was receiving wakes before its network", async () => {
      const waits = relayWaits();
      const sync = engine({ capture: capture(), waitForChange: waits.wait });
      await sync.start();
      await vi.advanceTimersByTimeAsync(0);

      await sync.reconnect();
      await vi.advanceTimersByTimeAsync(0);
      waits.fail(new Error("fetch failed"));
      await vi.advanceTimersByTimeAsync(499);
      expect(waits.sinces()).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(waits.sinces()).toHaveLength(3);
      await sync.stop();
    });

    it("forgets an outage once a read succeeds, so the next brief failure retries soon", async () => {
      const waits = relayWaits();
      const sync = engine({ capture: capture(), waitForChange: waits.wait });
      await sync.start();
      await vi.advanceTimersByTimeAsync(0);
      await outage(waits);
      await vi.advanceTimersByTimeAsync(2000);
      waits.answer(false);
      await vi.advanceTimersByTimeAsync(0);
      const reads = waits.sinces().length;

      waits.fail(new Error("fetch failed"));
      await vi.advanceTimersByTimeAsync(500);
      expect(waits.sinces()).toHaveLength(reads + 1);
      await sync.stop();
    });

    it("keeps backing off while the relay answers pulls but refuses held reads", async () => {
      const waits = relayWaits();
      const sync = engine({ capture: capture(), waitForChange: waits.wait });
      await sync.start();
      await vi.advanceTimersByTimeAsync(0);
      // The next read is due 2,000 ms from here.
      await outage(waits);
      expect(sync.snapshot().syncFailure).toBeNull();
      const reads = waits.sinces().length;

      for (const pulls of [2, 3, 4]) {
        await vi.advanceTimersByTimeAsync(500);
        await sync.retryNow({ countsAsAttempt: false });
        await vi.advanceTimersByTimeAsync(0);
        expect(pullMock).toHaveBeenCalledTimes(pulls);
      }
      await vi.advanceTimersByTimeAsync(499);
      expect(waits.sinces()).toHaveLength(reads);
      await vi.advanceTimersByTimeAsync(1);
      expect(waits.sinces()).toHaveLength(reads + 1);
      await sync.stop();
    });

    it("listens again after an outage although an upload still fails", async () => {
      const waits = relayWaits();
      const sync = engine({ capture: capture(), waitForChange: waits.wait });
      await sync.start();
      await vi.advanceTimersByTimeAsync(0);
      await outage(waits);
      const reads = waits.sinces().length;
      pushMock.mockRejectedValue(new Error("sync.push deadline elapsed"));
      pullMock.mockRejectedValueOnce(new RelayUnreachableError());
      await sync.retryNow({ countsAsAttempt: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(waits.sinces()).toHaveLength(reads);

      for (let retry = 0; retry < 2; retry += 1) {
        await sync.retryNow({ countsAsAttempt: false });
        await vi.advanceTimersByTimeAsync(0);
        expect(sync.snapshot().syncFailure).not.toBeNull();
        expect(waits.sinces()).toHaveLength(reads + 1);
      }
      await sync.stop();
    });

    it("checks a held wait after a reconnect although an upload still fails", async () => {
      const waits = relayWaits();
      const sync = engine({ capture: capture(), waitForChange: waits.wait });
      await sync.start();
      await vi.advanceTimersByTimeAsync(0);
      pushMock.mockRejectedValue(new Error("sync.push deadline elapsed"));
      await sync.retryNow({ countsAsAttempt: true });
      await vi.advanceTimersByTimeAsync(0);
      const reads = waits.sinces().length;
      await sync.reconnect();
      await vi.advanceTimersByTimeAsync(0);
      expect(sync.snapshot().syncFailure).not.toBeNull();
      expect(waits.sinces()).toHaveLength(reads + 1);
      await sync.stop();
    });

    it("keeps backing off while each sync still fails after its pull", async () => {
      const waits = relayWaits();
      const local = capture();
      const sync = engine({ capture: local, waitForChange: waits.wait });
      await sync.start();
      await vi.advanceTimersByTimeAsync(0);
      await outage(waits);
      const reads = waits.sinces().length;

      vi.mocked(local.countOpenConflicts).mockRejectedValue(new Error("engine busy"));
      for (const pulls of [2, 3, 4]) {
        await sync.retryNow({ countsAsAttempt: false });
        await vi.advanceTimersByTimeAsync(0);
        expect(pullMock).toHaveBeenCalledTimes(pulls);
        expect(sync.snapshot().syncFailure).not.toBeNull();
        expect(waits.sinces()).toHaveLength(reads);
      }

      vi.mocked(local.countOpenConflicts).mockResolvedValue(0);
      await sync.retryNow({ countsAsAttempt: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(sync.snapshot().syncFailure).toBeNull();
      expect(waits.sinces()).toHaveLength(reads + 1);
      await sync.stop();
    });

    it("pulls once on reconnecting when the same change keeps coming back", async () => {
      const waits = relayWaits();
      const sync = engine({ capture: capture(), waitForChange: waits.wait });
      await sync.start();
      await vi.advanceTimersByTimeAsync(0);
      waits.answer(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(pullMock).toHaveBeenCalledTimes(2);

      await sync.reconnect();
      await vi.advanceTimersByTimeAsync(0);
      waits.answer(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(pullMock).toHaveBeenCalledTimes(3);
      const reads = waits.sinces().length;
      await vi.advanceTimersByTimeAsync(999);
      expect(waits.sinces()).toHaveLength(reads);
      expect(pullMock).toHaveBeenCalledTimes(3);
      await sync.stop();
    });

    it("starts no read after stop() when a replaced read ends late", async () => {
      const waits = relayWaits({ ignoreAbort: true });
      const sync = engine({ capture: capture(), waitForChange: waits.wait });
      await sync.start();
      await vi.advanceTimersByTimeAsync(0);
      await sync.reconnect();
      await vi.advanceTimersByTimeAsync(0);
      expect(waits.sinces()).toHaveLength(1);

      const stopped = sync.stop();
      waits.answer(true);
      await stopped;
      await sync.reconnect();
      await vi.advanceTimersByTimeAsync(5000);
      expect(waits.sinces()).toHaveLength(1);
      expect(pullMock).toHaveBeenCalledTimes(1);
    });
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
});
