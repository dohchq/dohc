import {
  RelayOriginDivergedError,
  RelayUnauthorizedError,
  RelayIdentityMissingError,
  type MaterializeRelayPullPage,
  type PullWorkspaceFromRelayResult,
  type RelayMaterializedPath,
} from "@dohc/workspace-contracts/relay";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRelaySyncEngine, type RelaySyncOperations } from "./relaySyncEngine";
import { type RelayLogChange } from "./relayLogWait";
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
  pullStarting?: () => () => void;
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
