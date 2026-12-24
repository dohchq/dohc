import { RelayLimitReachedError } from "./engineRelayClient";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createWorkspaceActivity as createPhysicalWorkspaceActivity,
  WorkspaceActivityState,
  type ActivityWorkspace,
  type WorkspaceActivityOptions,
  type WorkspaceCaptureHooks,
} from "./workspaceActivity";
import {
  createInMemoryWorkspaceActivity as createWorkspaceActivity,
  idleObservation,
} from "./workspaceActivity.testSupport";
import type { WorkspaceObservationCallbacks } from "./workspaceFileObservation";
import { observeWorkspaceFiles } from "./workspaceFileObservation";
import { createTestScratch } from "./testTemp";
import type { ActiveAgentRun } from "../agents/activeAgentRun";
import { SyncStatusResult } from "../ipc/bridgeContract";
import { HistoryStillPausedError } from "../ipc/errorWords";

// chmod does not stop a folder being opened on Windows, so the test refuses it here.
const unopenable = vi.hoisted(() => new Set<string>());
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    opendir: (path: string, ...rest: []) =>
      unopenable.has(path)
        ? Promise.reject(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }))
        : fs.opendir(path, ...rest),
  };
});

let root: string;

beforeEach(async () => {
  root = await createTestScratch("dohc-activity-");
});

afterEach(async () => {
  unopenable.clear();
  await rm(root, { recursive: true, force: true });
});

const ATTACHMENT_ID = Symbol("activity-test-attachment");

function workspace(): ActivityWorkspace {
  return {
    workspaceId: "activity-test",
    rootPath: root,
    attachmentId: ATTACHMENT_ID,
    kind: "personal",
    mode: "local-first",
  };
}

describe("workspaceActivity capture hooks", () => {
  it("reports locked and unprotected files until an unlock restores them and syncs", async () => {
    let hooks!: WorkspaceCaptureHooks;
    const restore = vi.fn(async () => {});
    const retryNow = vi.fn(async () => undefined);
    const service = createPhysicalWorkspaceActivity(() => {}, {
      observationFor: idleObservation,
      captureFor: (_workspace, value) => {
        hooks = value;
        return {
          shareView: false,
          capture: {
            start: vi.fn(),
            stop: vi.fn(async () => {}),
            settleAndCloseAllLiveSessions: vi.fn(async () => {}),
            restoreLockedProtectedFiles: restore,
          } as never,
        };
      },
    });
    const state = new WorkspaceActivityState();
    await service.open(workspace(), state);
    state.entry!.engine = { retryNow, snapshot: () => ({}), stop: async () => {} } as never;
    const protectedFiles = () => service.getStatus(workspace(), state).protectedFiles;

    hooks.onProtectedFilesLocked?.(false);
    expect(protectedFiles()).toBeUndefined();
    hooks.onProtectedFilesLocked?.(true);
    expect(protectedFiles()).toBe("locked");
    await service.protectedFilesUnlocked(workspace(), state);
    expect(restore).toHaveBeenCalledOnce();
    expect(retryNow).toHaveBeenCalledOnce();
    expect(protectedFiles()).toBeUndefined();

    const lockedAtOpen = vi.fn(async () => "locked" as const);
    await expect(service.checkProtectedFiles(workspace(), state, lockedAtOpen)).resolves.toBe(true);
    expect(protectedFiles()).toBe("locked");
    await service.protectedFilesUnlocked(workspace(), state);
    expect(restore).toHaveBeenCalledTimes(2);
    expect(retryNow).toHaveBeenCalledTimes(2);

    const nothingYet = vi.fn(async () => undefined);
    await expect(service.checkProtectedFiles(workspace(), state, nothingYet)).resolves.toBe(false);
    const unreachable = vi.fn(async () => {
      throw new Error("relay down");
    });
    vi.spyOn(console, "error").mockImplementationOnce(() => {});
    await service.checkProtectedFiles(workspace(), state, unreachable);
    const missing = vi.fn(async () => "need-passphrase" as const);
    await expect(service.checkProtectedFiles(workspace(), state, missing)).resolves.toBe(true);
    expect(protectedFiles()).toBe("need-passphrase");
    await service.checkProtectedFiles(workspace(), state, missing);
    expect(missing).toHaveBeenCalledOnce();

    await service.protectedFilesUnlocked(workspace(), state);
    expect(restore).toHaveBeenCalledTimes(3);
    expect(retryNow).toHaveBeenCalledTimes(2);
    expect(protectedFiles()).toBeUndefined();
    expect(service.getStatus(workspace(), state).protectedFilesConfirmed).toBeUndefined();
    const present = vi.fn(async () => null);
    await expect(service.checkProtectedFiles(workspace(), state, present)).resolves.toBe(true);
    expect(protectedFiles()).toBeUndefined();
    expect(service.getStatus(workspace(), state).protectedFilesConfirmed).toBe(true);
    await service.protectedFilesUnlocked(workspace(), state, { confirmed: true });
    expect(service.getStatus(workspace(), state).protectedFilesConfirmed).toBe(true);
    await service.stop(state);
  });

  it("counts a person's retry as an attempt, and only reconnects after a wake", async () => {
    const service = createPhysicalWorkspaceActivity(() => {}, {
      observationFor: idleObservation,
      captureFor: () => ({
        shareView: false,
        capture: {
          start: vi.fn(),
          stop: vi.fn(async () => {}),
          settleAndCloseAllLiveSessions: vi.fn(async () => {}),
        } as never,
      }),
    });
    const state = new WorkspaceActivityState();
    await service.open(workspace(), state);
    const retryNow = vi.fn(async (_options: { countsAsAttempt: boolean }) => undefined);
    const reconnect = vi.fn(async () => undefined);
    state.entry!.engine = {
      retryNow,
      reconnect,
      snapshot: () => ({}),
      stop: async () => {},
    } as never;

    await service.retryCloudSync(state, "reconnect");
    expect(reconnect).toHaveBeenCalledOnce();
    expect(retryNow).not.toHaveBeenCalled();
    await service.retryCloudSync(state, "person");
    expect(reconnect).toHaveBeenCalledOnce();
    expect(retryNow.mock.calls).toEqual([[{ countsAsAttempt: true }]]);
    await service.stop(state);
  });

  it.each([false, true])(
    "drains and resyncs failed observation before closing live sessions (%s)",
    async (fails) => {
      const steps: string[] = [];
      const drainFailed = vi.fn(() => {
        steps.push("unconfirmed");
      });
      const activity = createWorkspaceActivity(vi.fn(), {
        observationFor: () => ({
          ...idleObservation(workspace(), {} as never),
          stop: async () => {
            steps.push("drain");
            if (fails) throw new Error("drain failed");
          },
        }),
        captureFor: () => ({
          shareView: false,
          capture: {
            start: () => {},
            observationDrainFailed: drainFailed,
            resyncFileObservation: async () => {
              steps.push("resync");
            },
            settleAndCloseAllLiveSessions: async () => {
              steps.push("sessions");
            },
            stop: async () => {
              steps.push("capture");
            },
          } as never,
        }),
      });
      await activity.open(workspace());
      const closed = activity.close("activity-test");
      if (fails) await expect(closed).rejects.toThrow("drain failed");
      else await closed;
      expect(steps).toEqual(
        fails
          ? ["drain", "unconfirmed", "resync", "sessions", "capture"]
          : ["drain", "sessions", "capture"],
      );
    },
  );

  it("keeps an old attachment close from stopping its successor", async () => {
    const successorRoot = await createTestScratch("dohc-activity-successor-");
    const oldCaptureStop = vi.fn(async () => undefined);
    const successorCaptureStop = vi.fn(async () => undefined);
    const activity = createPhysicalWorkspaceActivity(() => {}, {
      observationFor: idleObservation,
      captureFor: (candidate) => ({
        shareView: false,
        capture: {
          start: vi.fn(),
          settleAndCloseAllLiveSessions: vi.fn(async () => undefined),
          stop: candidate.rootPath === root ? oldCaptureStop : successorCaptureStop,
        } as never,
      }),
    });
    const oldState = new WorkspaceActivityState();
    const successorState = new WorkspaceActivityState();
    const oldWorkspace = workspace();
    const successorWorkspace = {
      ...oldWorkspace,
      rootPath: successorRoot,
    };
    try {
      await activity.open(oldWorkspace, oldState);
      await activity.open(successorWorkspace, successorState);

      await activity.close(oldWorkspace, oldState);

      expect(oldCaptureStop).toHaveBeenCalledOnce();
      expect(successorCaptureStop).not.toHaveBeenCalled();
      expect(activity.isOpen(successorState)).toBe(true);
    } finally {
      await activity.stop(successorState);
      await rm(successorRoot, { recursive: true, force: true });
    }
  });

  it.each(["coalesced with the pull", "with no pull echo"])(
    "delivers a local edit %s without another pull",
    async (scenario) => {
      const notify = vi.fn();
      const onWatcherBatch = vi.fn();
      const observeFileEvents = vi.fn();
      let wake!: () => void;
      const read = vi.fn().mockResolvedValue({
        cursor: { generation: "first", revision: 1 },
        ready: true,
        resync: false,
        facts: [],
        foldersChanged: false,
      });
      const activity = createPhysicalWorkspaceActivity(notify, {
        observationFor: (_w, callbacks) =>
          observeWorkspaceFiles({
            callbacks,
            read,
            onError: vi.fn(),
            subscribe(onWake) {
              wake = onWake;
              return () => {};
            },
          }),
        onWatcherBatch,
        captureFor: () => ({
          shareView: false,
          capture: {
            start() {},
            observeFileEvents,
            settleAndCloseAllLiveSessions: async () => {},
            stop: async () => {},
          } as never,
        }),
      });
      const w = workspace();
      const state = new WorkspaceActivityState();
      await activity.open(w, state);
      await writeFile(join(root, "automation.ts"), "pulled definition");
      activity.pullStarting(state);
      await activity.handlePulledPaths(state, ["automation.ts"]);
      expect(onWatcherBatch).toHaveBeenCalledExactlyOnceWith(w, [
        { path: "automation.ts", operation: "update" },
      ]);
      activity.pullFinished(state);
      onWatcherBatch.mockClear();
      if (scenario === "with no pull echo") {
        wake();
        await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
        expect(onWatcherBatch).not.toHaveBeenCalled();
      }
      await writeFile(join(root, "automation.ts"), "local definition");
      const seenDefinitions: Promise<string>[] = [];
      onWatcherBatch.mockImplementation((_workspace, events) => {
        for (const event of events) seenDefinitions.push(readFile(join(root, event.path), "utf8"));
      });
      read.mockResolvedValueOnce({
        cursor: { generation: "first", revision: 2 },
        ready: true,
        resync: false,
        facts: [{ path: "automation.ts", kind: "changed" }],
        foldersChanged: false,
      });
      wake();
      await vi.waitFor(() => expect(observeFileEvents).toHaveBeenCalledOnce());
      expect(onWatcherBatch).toHaveBeenCalledExactlyOnceWith(w, [
        { path: "automation.ts", operation: "update" },
      ]);
      expect(await Promise.all(seenDefinitions)).toEqual(["local definition"]);
      expect(notify).toHaveBeenLastCalledWith({
        workspaceId: w.workspaceId,
        paths: ["automation.ts"],
        pathSetChanged: false,
      });
      await activity.stop(state);
    },
  );

  it("claims the single attribution slot atomically and clears by owner run id", async () => {
    const setActiveAgentRun = vi.fn(async () => undefined);
    const activity = createWorkspaceActivity(() => {}, {
      captureFor: () => ({
        shareView: false,
        capture: {
          start: vi.fn(),
          setActiveAgentRun,
          settleAndCloseAllLiveSessions: vi.fn(async () => undefined),
          stop: vi.fn(async () => undefined),
        } as never,
      }),
    });
    await activity.open(workspace());
    const first = {
      agentId: "chat-runner",
      onBehalfOf: "local",
      agentRunId: "run-1",
      depth: 0,
    };
    const second = {
      agentId: "panel",
      onBehalfOf: "local",
      agentRunId: "run-2",
      depth: 0,
    };
    expect(await activity.claimAgentRun("activity-test", first)).toBe(true);
    expect(await activity.claimAgentRun("activity-test", second)).toBe(false);
    await activity.clearAgentRun("activity-test", second.agentRunId);
    expect(setActiveAgentRun).toHaveBeenLastCalledWith(first);
    expect(activity.hasAgentRun("activity-test")).toBe(true);
    await activity.clearAgentRun("activity-test", first.agentRunId);
    expect(setActiveAgentRun).toHaveBeenLastCalledWith(null);
    expect(activity.hasAgentRun("activity-test")).toBe(false);
    expect(await activity.claimAgentRun("activity-test", second)).toBe(true);
    await activity.stopAll();
  });
});

describe("workspaceActivity agent run state", () => {
  function heldCapture() {
    const held: Array<() => void> = [];
    let holdNext = false;
    const setActiveAgentRun = vi.fn(async (_run: ActiveAgentRun | null) => {
      if (!holdNext) return;
      holdNext = false;
      await new Promise<void>((release) => held.push(release));
    });
    return {
      setActiveAgentRun,
      holdNext: () => {
        holdNext = true;
      },
      release: () => held.shift()?.(),
      decision: () => ({
        shareView: false,
        capture: {
          start: vi.fn(),
          setActiveAgentRun,
          settleAndCloseAllLiveSessions: vi.fn(async () => undefined),
          stop: vi.fn(async () => undefined),
        } as never,
      }),
    };
  }
  const run = (agentRunId: string, agentId = "dohc-mcp"): ActiveAgentRun => ({
    agentId,
    onBehalfOf: "local",
    agentRunId,
    depth: 0,
  });
  const id = "activity-test";

  async function opened() {
    const capture = heldCapture();
    const activity = createWorkspaceActivity(() => {}, {
      captureFor: capture.decision,
    });
    await activity.open(workspace());
    return { activity, capture };
  }

  it("stops recording when restoring the agent author fails during reopen", async () => {
    const setActiveAgentRun = vi.fn(async (_run: ActiveAgentRun | null) => {});
    const start = vi.fn();
    const stop = vi.fn(async () => {});
    const observeFileEvents = vi.fn();
    let observation!: WorkspaceObservationCallbacks;
    const activity = createPhysicalWorkspaceActivity(vi.fn(), {
      observationFor: (w, callbacks) => {
        observation = callbacks;
        return idleObservation(w, callbacks);
      },
      captureFor: () => ({
        shareView: false,
        capture: {
          start,
          stop,
          observeFileEvents,
          setActiveAgentRun,
          settleAndCloseAllLiveSessions: async () => {},
        } as never,
      }),
    });
    const w = workspace();
    const state = new WorkspaceActivityState();
    try {
      await activity.open(w, state);
      await activity.claimAgentRun(w, state, { ...run("dispatch-1"), dispatch: "run" });
      await activity.close(w, state, { preserveAgentRun: true });
      start.mockClear();
      stop.mockClear();
      setActiveAgentRun.mockRejectedValueOnce(new Error("author unavailable"));
      const status = await activity.open(w, state);
      expect(status.historyRecordingUnavailable).toBe(true);
      expect(stop).toHaveBeenCalledOnce();
      expect(start).not.toHaveBeenCalled();
      expect(activity.agentRunSlot(state)?.run.agentId).toBe("dohc-mcp");
      observation.facts([{ path: "note.md", kind: "changed" }]);
      expect(observeFileEvents).not.toHaveBeenCalled();
    } finally {
      await activity.close(w, state);
    }
  });

  it("holds a dispatched run's secret only while that run holds the slot", async () => {
    const { activity, capture } = await opened();
    const secret = "a".repeat(64);
    await activity.claimAgentRun(id, run("cli-run"), undefined, secret);
    expect(activity.agentRunSlot(id)?.secret).toBeNull();
    await activity.clearAgentRun(id, "cli-run");
    await activity.claimAgentRun(id, { ...run("dispatch-1"), dispatch: "run" }, undefined, secret);
    expect(activity.agentRunSlot(id)?.secret).toBe(secret);
    expect(
      await activity.claimAgentRun(
        id,
        { ...run("dispatch-2"), dispatch: "run" },
        undefined,
        "b".repeat(64),
      ),
    ).toBe(false);
    expect(activity.agentRunSlot(id)?.secret).toBe(secret);
    capture.setActiveAgentRun.mockRejectedValueOnce(new Error("capture could not flush"));
    await expect(activity.clearAgentRun(id, "dispatch-1")).rejects.toThrow(
      "capture could not flush",
    );
    expect(activity.hasAgentRun(id)).toBe(true);
    expect(activity.agentRunSlot(id)?.secret).toBeNull();
    await activity.clearAgentRun(id, "dispatch-1");
    expect(activity.hasAgentRun(id)).toBe(false);
    await activity.stopAll();
  });
});

describe("workspaceActivity history-off status", () => {
  it.each([
    { syncsWithServer: true, buildFails: true, notRunning: true },
    { syncsWithServer: false, buildFails: true, notRunning: undefined },
    { syncsWithServer: true, buildFails: false, notRunning: undefined },
  ])(
    "says sync is not running only when a server-synced workspace's capture build fails: %o",
    async ({ syncsWithServer, buildFails, notRunning }) => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const activity = createWorkspaceActivity(() => {}, {
        cloudStateFor: () => ({ syncsWithServer }),
        captureFor: () => {
          if (buildFails) throw new Error("engine store unavailable");
          return { capture: null, shareView: false };
        },
      });
      const status = await activity.open(workspace());
      expect(status.syncNotRunning).toBe(notRunning);
      expect(activity.getStatus("activity-test").syncNotRunning).toBe(notRunning);
      errorSpy.mockRestore();
      await activity.stopAll();
    },
  );
});

describe("workspaceActivity cloud sync nudge", () => {
  it("queueCloudSync reaches the workspace's engine and no-ops everywhere else", async () => {
    let queued = 0;
    const engine = {
      start: async () => {},
      queueSync: () => {
        queued += 1;
      },
      queueWatchedUpload: () => {},
      queuePull: () => {},
      retryNow: async () => undefined,
      reconnect: async () => undefined,
      pushRecorded: async () => undefined,
      drainRecorded: async () => undefined,
      catchUp: async () => undefined,
      snapshot: () => ({
        syncFailure: null,
        retrying: false,
        syncing: false,
        lastSyncedAtMs: null,
        pendingChangeCount: 0,
        conflictCount: 0,
        authExpired: false,
        sharingDeclined: [
          {
            path: "notes/large.md",
            objectId: "notes/large.md",
            versionId: "main",
            lineagePruned: false,
            headBlobSha256: null,
            constraint: "MAX_YDOC_UPDATE_BYTES",
            limitBytes: 262_144,
            observedBytes: 280_001,
          },
        ],
      }),
      stop: async () => {},
    };
    const activity = createWorkspaceActivity(() => {}, {
      engineFor: () => engine,
      cloudStateFor: () => ({}),
    });
    // Before open: silently nothing (a resolve on an unopened workspace
    // cannot happen, but the method must never throw).
    activity.queueCloudSync("activity-test");
    expect(queued).toBe(0);

    const status = await activity.open(workspace());
    expect(status.sharingDeclined).toEqual(engine.snapshot().sharingDeclined);
    activity.queueCloudSync("activity-test");
    expect(queued).toBe(1);
    await activity.stopAll();
  });

  it("never lets a slow Collections answer for one workspace change another", async () => {
    const notify = vi.fn();
    const slow = Promise.withResolvers<boolean>();
    const other: ActivityWorkspace = {
      ...workspace(),
      workspaceId: "activity-other",
      attachmentId: Symbol("other"),
    };
    const service = createPhysicalWorkspaceActivity(notify, {
      observationFor: idleObservation,
      collectionsWaitingFor: (target) =>
        target.workspaceId === "activity-test" ? slow.promise : Promise.resolve(false),
    });
    const a = new WorkspaceActivityState();
    const b = new WorkspaceActivityState();
    await service.open(workspace(), a);
    await service.open(other, b);
    notify.mockClear();
    slow.resolve(true);
    await slow.promise;
    expect(service.getStatus(workspace(), a).collectionsWaitingForSync).toBe("sync");
    expect(service.getStatus(other, b).collectionsWaitingForSync).toBeUndefined();
    await vi.waitFor(() => expect(notify).toHaveBeenCalled());
    expect(notify.mock.calls).toEqual([[{ workspaceId: "activity-test" }]]);
    await service.stop(a);
    await service.stop(b);
  });

  it("refuses to drain what the workspace recorded when no sync engine runs", async () => {
    const drainRecorded = vi.fn(async () => undefined);
    const engine = {
      start: async () => {},
      queueSync: () => {},
      queueWatchedUpload: () => {},
      queuePull: () => {},
      retryNow: async () => undefined,
      reconnect: async () => undefined,
      pushRecorded: async () => undefined,
      drainRecorded,
      catchUp: async () => undefined,
      snapshot: () => ({
        syncFailure: null,
        retrying: false,
        syncing: false,
        lastSyncedAtMs: null,
        pendingChangeCount: 0,
        conflictCount: 0,
        authExpired: false,
        sharingDeclined: [],
      }),
      stop: async () => {},
    };
    let signedIn = false;
    const activity = createWorkspaceActivity(() => {}, {
      engineFor: () => (signedIn ? engine : null),
      cloudStateFor: () => ({}),
    });
    await activity.open(workspace());
    await expect(activity.drainRecorded("activity-test")).rejects.toThrow(
      "dohc could not send changes to your server because sync is not running for this workspace.",
    );
    await activity.stopAll();

    signedIn = true;
    await activity.open(workspace());
    await expect(activity.drainRecorded("activity-test")).resolves.toBeUndefined();
    expect(drainRecorded).toHaveBeenCalledOnce();
    await activity.stopAll();
  });

  // Main's completed sign-in stops every engine and attaches one built from
  // the new session, as adoptCompletedCloudLoginSession does. Main builds no
  // engine for a paused workspace, whose pause removed its remote.
  describe("signing in again after the server stopped accepting the sign-in", () => {
    function engineFor(remote: () => boolean) {
      const built: Array<{ start: ReturnType<typeof vi.fn>; expire: () => void }> = [];
      const build = () => {
        if (!remote()) return null;
        let authExpired = false;
        const start = vi.fn(async () => {});
        built.push({
          start,
          expire: () => {
            authExpired = true;
          },
        });
        return {
          start,
          queueSync: () => {},
          queueWatchedUpload: () => {},
          queuePull: () => {},
          retryNow: async () => undefined,
          reconnect: async () => undefined,
          pushRecorded: async () => undefined,
          drainRecorded: async () => undefined,
          catchUp: async () => undefined,
          snapshot: () => ({
            syncFailure: null,
            retrying: false,
            syncing: false,
            lastSyncedAtMs: null,
            pendingChangeCount: 0,
            conflictCount: 0,
            authExpired,
            sharingDeclined: [],
          }),
          stop: async () => {},
        };
      };
      return { build, built };
    }

    it("resumes sync on the new sign-in's engine, with no pause and no enable", async () => {
      const engines = engineFor(() => true);
      const service = createPhysicalWorkspaceActivity(() => {}, {
        observationFor: idleObservation,
        cloudStateFor: () => ({}),
        engineFor: engines.build,
      });
      const state = new WorkspaceActivityState();
      await service.open(workspace(), state);
      engines.built[0]!.expire();
      expect(service.getStatus(workspace(), state).state).toBe("sign-in-expired");

      await service.stopEngine(state, false);
      service.reconcileCloud(state, engines.build, false);
      const status = SyncStatusResult.parse(service.getStatus(workspace(), state));
      expect(status.state).toBe("synced");
      expect(status.syncPause).toBeUndefined();
      expect(engines.built).toHaveLength(2);
      expect(engines.built[1]!.start).toHaveBeenCalledOnce();
      await service.stop(state);
    });
  });

  describe("the workspace name the server shows the owner", () => {
    type SendWorkspaceName = NonNullable<WorkspaceActivityOptions["sendWorkspaceName"]>;
    const syncEngine = () => ({
      start: vi.fn(async () => {}),
      queueSync: () => {},
      queueWatchedUpload: () => {},
      queuePull: () => {},
      retryNow: async () => undefined,
      reconnect: async () => undefined,
      pushRecorded: async () => undefined,
      drainRecorded: async () => undefined,
      catchUp: async () => undefined,
      snapshot: () => ({
        syncFailure: null,
        retrying: false,
        syncing: false,
        lastSyncedAtMs: null,
        pendingChangeCount: 0,
        conflictCount: 0,
        authExpired: false,
        sharingDeclined: [],
      }),
      stop: async () => {},
    });

    it("sends the name once each time a sync engine attaches, and not without one", async () => {
      let signedIn = true;
      const build = () => (signedIn ? syncEngine() : null);
      const sendWorkspaceName = vi.fn<SendWorkspaceName>(async () => {});
      const service = createPhysicalWorkspaceActivity(() => {}, {
        observationFor: idleObservation,
        cloudStateFor: () => ({}),
        engineFor: build,
        sendWorkspaceName,
      });
      const state = new WorkspaceActivityState();
      await service.open(workspace(), state);
      expect(sendWorkspaceName).toHaveBeenCalledTimes(1);
      expect(sendWorkspaceName).toHaveBeenLastCalledWith(
        expect.objectContaining({ workspaceId: "activity-test", rootPath: root }),
      );

      await service.stopEngine(state, false);
      service.reconcileCloud(state, build, false);
      service.reconcileCloud(state, build, false);
      expect(sendWorkspaceName).toHaveBeenCalledTimes(2);

      await service.stopEngine(state, false);
      await service.enableCloud(workspace(), state);
      await service.enableCloud(workspace(), state);
      expect(sendWorkspaceName).toHaveBeenCalledTimes(3);

      await service.stopEngine(state, false);
      signedIn = false;
      service.reconcileCloud(state, build, false);
      expect(sendWorkspaceName).toHaveBeenCalledTimes(3);
      await service.stop(state);
    });
  });

  describe("a home that turns sync on again", () => {
    const engine = (over: { claimRefused?: boolean; authExpired?: boolean } = {}) => ({
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      snapshot: () => ({
        syncFailure: over.claimRefused
          ? { cause: "claim-refused", detail: "", sinceMs: 1, attempts: 1 }
          : null,
        retrying: false,
        syncing: false,
        lastSyncedAtMs: null,
        pendingChangeCount: 0,
        conflictCount: 0,
        authExpired: over.authExpired === true,
        sharingDeclined: [],
      }),
    });

    async function opened(first: ReturnType<typeof engine>) {
      const next = engine();
      const built = [first, next];
      const service = createPhysicalWorkspaceActivity(() => {}, {
        observationFor: idleObservation,
        cloudStateFor: () => ({}),
        engineFor: () => built.shift() as never,
      });
      const state = new WorkspaceActivityState();
      await service.open(workspace(), state);
      return { service, state, next };
    }

    it.each([{ claimRefused: true }, { authExpired: true }])(
      "gets a new engine in place of one that waits for the person (%o)",
      async (why) => {
        const first = engine(why);
        const { service, state, next } = await opened(first);
        expect(service.isCloudActive(state)).toBe(false);
        await service.enableCloud(workspace(), state);
        expect(first.stop).toHaveBeenCalledOnce();
        expect(next.start).toHaveBeenCalledOnce();
        expect(service.isCloudActive(state)).toBe(true);
        await service.stop(state);
      },
    );

    it("runs one engine when a sign-in finishes while the home opens", async () => {
      let ready!: () => void;
      const watching = new Promise<void>((resolve) => (ready = resolve));
      const observing = vi.fn((...input: Parameters<typeof idleObservation>) => ({
        ...idleObservation(...input),
        ready: watching,
      }));
      const [first, second] = [engine(), engine()];
      const built = [first, second];
      const build = () => built.shift() as never;
      const service = createPhysicalWorkspaceActivity(() => {}, {
        observationFor: observing,
        cloudStateFor: () => ({}),
        engineFor: build,
      });
      const state = new WorkspaceActivityState();
      const opening = service.open(workspace(), state);
      await vi.waitFor(() => expect(observing).toHaveBeenCalled());
      service.reconcileCloud(state, build, false);
      expect(first.start).toHaveBeenCalledOnce();
      ready();
      await opening;
      expect(second.start).not.toHaveBeenCalled();
      await service.stop(state);
      expect(first.stop).toHaveBeenCalledOnce();
    });

    it("tells every window when a saved home has no engine to run", async () => {
      const notify = vi.fn();
      const service = createPhysicalWorkspaceActivity(notify, {
        observationFor: idleObservation,
        cloudStateFor: () => ({}),
        engineFor: () => null,
      });
      const state = new WorkspaceActivityState();
      await service.open(workspace(), state);
      notify.mockClear();
      await expect(service.enableCloud(workspace(), state)).rejects.toThrow();
      expect(notify).toHaveBeenCalledExactlyOnceWith({ workspaceId: "activity-test" });
      await service.stop(state);
    });

    it("keeps an engine that tries again by itself", async () => {
      const first = engine();
      const { service, state, next } = await opened(first);
      await service.enableCloud(workspace(), state);
      expect(first.stop).not.toHaveBeenCalled();
      expect(next.start).not.toHaveBeenCalled();
      await service.stop(state);
    });

    it.each(["closes", "signs out"])(
      "starts no engine if it %s while the old one stops",
      async (change) => {
        const first = engine({ claimRefused: true });
        const { service, state, next } = await opened(first);
        let stopped!: () => void;
        const stopping = new Promise<void>((resolve) => (stopped = resolve));
        first.stop.mockReturnValue(stopping);
        const enabling = service.enableCloud(workspace(), state);
        const ended =
          change === "closes" ? service.close(workspace(), state) : service.stopEngine(state);
        stopped();
        await Promise.all([enabling, ended]);
        expect(next.start).not.toHaveBeenCalled();
        expect(service.isCloudActive(state)).toBe(false);
        await service.stop(state);
      },
    );
  });

  it.each(["The server is busy.", "dohc could not reach the server.", "relay-server-internal"])(
    "keeps the engine when the first upload fails after sync is saved (%s)",
    async (message) => {
      const failing = {
        start: vi.fn(async () => {
          throw new Error(message);
        }),
        stop: vi.fn(async () => {}),
        snapshot: () => ({
          syncFailure: { cause: "unknown", detail: message, sinceMs: 1, attempts: 1 },
          retrying: false,
          syncing: false,
          lastSyncedAtMs: null,
          pendingChangeCount: 1,
          conflictCount: 0,
          authExpired: false,
          sharingDeclined: [],
        }),
      };
      let saved = false;
      const service = createPhysicalWorkspaceActivity(() => {}, {
        observationFor: idleObservation,
        cloudStateFor: () => ({}),
        engineFor: () => (saved ? (failing as never) : null),
      });
      const state = new WorkspaceActivityState();
      await service.open(workspace(), state);
      saved = true;
      await service.enableCloud(workspace(), state);
      expect(failing.stop).not.toHaveBeenCalled();
      expect(service.isCloudActive(state)).toBe(true);
      expect(service.getStatus(workspace(), state).state).toBe("sync-failed");
      await service.stop(state);
    },
  );

  it("keeps the engine when a home turned on at a limit is refused, but not a failed join", async () => {
    const stop = vi.fn(async () => undefined);
    const refused = {
      start: vi.fn(async () => {
        throw new RelayLimitReachedError();
      }),
      stop,
      snapshot: () => ({
        syncFailure: { cause: "limit-reached", detail: "", sinceMs: 1, attempts: 1 },
        retrying: false,
        syncing: false,
        lastSyncedAtMs: null,
        pendingChangeCount: 0,
        conflictCount: 0,
        authExpired: false,
        sharingDeclined: [],
      }),
    };
    let signedIn = false;
    const service = createPhysicalWorkspaceActivity(() => {}, {
      observationFor: idleObservation,
      cloudStateFor: () => ({}),
      engineFor: () => (signedIn ? (refused as never) : null),
    });
    const state = new WorkspaceActivityState();
    await service.open(workspace(), state);
    signedIn = true;
    await expect(
      service.enableCloud(workspace(), state, { joinBootstrap: true }),
    ).rejects.toBeInstanceOf(RelayLimitReachedError);
    expect(stop).toHaveBeenCalledTimes(1);

    await service.enableCloud(workspace(), state);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(service.getStatus(workspace(), state)).toMatchObject({
      state: "sync-failed",
      syncFailure: { cause: "limit-reached" },
    });
    await service.stop(state);
  });

  it("stops the capture and forgets the entry when an engine stop rejects", async () => {
    const stopError = new Error("engine stop failed");
    const firstCaptureStop = vi.fn(async () => undefined);
    const secondCaptureStop = vi.fn(async () => undefined);
    let captureBuilds = 0;
    let engineBuilds = 0;
    const activity = createWorkspaceActivity(() => {}, {
      captureFor: () => {
        captureBuilds += 1;
        return {
          capture: {
            start: vi.fn(),
            observeFileEvents: vi.fn(),
            settleAndCloseAllLiveSessions: vi.fn(async () => undefined),
            stop: captureBuilds === 1 ? firstCaptureStop : secondCaptureStop,
          } as never,
          shareView: false,
        };
      },
      engineFor: () => {
        engineBuilds += 1;
        return {
          start: async () => undefined,
          queueSync: () => undefined,
          queueWatchedUpload: () => {},
          queuePull: () => undefined,
          retryNow: async () => undefined,
          reconnect: async () => undefined,
          pushRecorded: async () => undefined,
          drainRecorded: async () => undefined,
          catchUp: async () => undefined,
          snapshot: () => ({
            syncFailure: null,
            retrying: false,
            syncing: false,
            lastSyncedAtMs: null,
            pendingChangeCount: 0,
            conflictCount: 0,
            authExpired: false,
            sharingDeclined: [],
          }),
          stop: async () => {
            if (engineBuilds === 1) throw stopError;
          },
        };
      },
      cloudStateFor: () => ({}),
    });
    await activity.open(workspace());

    await expect(activity.close("activity-test")).rejects.toBe(stopError);

    expect(firstCaptureStop).toHaveBeenCalledOnce();
    expect(activity.listOpenWorkspaceIds()).toEqual([]);
    await expect(activity.open(workspace())).resolves.toBeDefined();
    expect(activity.listOpenWorkspaceIds()).toEqual(["activity-test"]);
    expect(captureBuilds).toBe(2);
    await activity.close("activity-test");
    expect(secondCaptureStop).toHaveBeenCalledOnce();
  });

  it("reports a workspace folder that disappeared without a watcher event, and clears it once the folder is back", async () => {
    const activity = createWorkspaceActivity(vi.fn(), { folderCheckMs: 20 });
    await activity.open(workspace());
    expect(activity.getStatus("activity-test").workspaceFolderMissing).toBeUndefined();

    await rm(root, { recursive: true, force: true });
    await vi.waitFor(() =>
      expect(activity.getStatus("activity-test").workspaceFolderMissing).toBe(true),
    );

    await mkdir(root);
    await vi.waitFor(() =>
      expect(activity.getStatus("activity-test").workspaceFolderMissing).toBeUndefined(),
    );
    await activity.stopAll();
  });

  it("reports a folder dohc can't open as the one problem, and restarts History before clearing it", async () => {
    let hooks!: WorkspaceCaptureHooks;
    let finishRetry!: () => void;
    const retryHistoryCapture = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishRetry = resolve;
        }),
    );
    const activity = createWorkspaceActivity(vi.fn(), {
      folderCheckMs: 20,
      captureFor: (_workspace, captureHooks) => {
        hooks = captureHooks;
        return {
          shareView: false,
          capture: {
            start: vi.fn(),
            observeFileEvents: vi.fn(),
            settleAndCloseAllLiveSessions: vi.fn(async () => undefined),
            stop: vi.fn(async () => undefined),
            retryHistoryCapture,
            listKeptCopies: vi.fn(async () => {
              hooks.onOutsideWriteCopies?.([], null);
              hooks.onProtectedCopies?.([], null);
            }),
          } as never,
        };
      },
    });
    await activity.open(workspace());

    unopenable.add(root);
    hooks.onCaptureOutcome("other");
    const notOpened = "dohc has not finished opening this workspace. Try again when it opens.";
    hooks.onOutsideWriteCopies?.(null, notOpened);
    hooks.onProtectedCopies?.(null, notOpened);
    await vi.waitFor(() =>
      expect(activity.getStatus("activity-test").workspaceFolderUnreadable).toBe(true),
    );
    const locked = activity.getStatus("activity-test");
    expect(locked.workspaceFolderMissing).toBeUndefined();
    expect(locked.historyCaptureFailed).toBeUndefined();
    expect(locked.outsideWriteCopyReadError).toBeNull();
    expect(locked.protectedCopyReadError).toBeNull();

    unopenable.delete(root);
    await vi.waitFor(() => expect(retryHistoryCapture).toHaveBeenCalledOnce());
    // The first new note after the cover lifts needs History running again.
    expect(activity.getStatus("activity-test").workspaceFolderUnreadable).toBe(true);
    hooks.onCaptureOutcome(null);
    finishRetry();
    await vi.waitFor(() =>
      expect(activity.getStatus("activity-test").workspaceFolderUnreadable).toBeUndefined(),
    );
    // Nothing the outage left behind shows as the cover lifts.
    const recovered = activity.getStatus("activity-test");
    expect(recovered.outsideWriteCopyReadError).toBeNull();
    expect(recovered.protectedCopyReadError).toBeNull();
    expect(retryHistoryCapture).toHaveBeenCalledOnce();
    await activity.stopAll();
  });

  it("clears an unreadable folder even when History can't restart", async () => {
    const retryHistoryCapture = vi.fn(async () => {
      throw new Error("History is still paused.");
    });
    const activity = createWorkspaceActivity(vi.fn(), {
      folderCheckMs: 20,
      captureFor: () => ({
        shareView: false,
        capture: {
          start: vi.fn(),
          observeFileEvents: vi.fn(),
          settleAndCloseAllLiveSessions: vi.fn(async () => undefined),
          stop: vi.fn(async () => undefined),
          retryHistoryCapture,
          listKeptCopies: vi.fn(async () => undefined),
        } as never,
      }),
    });
    await activity.open(workspace());
    unopenable.add(root);
    await activity.checkFolderNow("activity-test");
    expect(activity.getStatus("activity-test").workspaceFolderUnreadable).toBe(true);

    unopenable.delete(root);
    // A check on a failed call never clears it; only the timer does.
    await activity.checkFolderNow("activity-test");
    expect(activity.getStatus("activity-test").workspaceFolderUnreadable).toBe(true);
    await vi.waitFor(() =>
      expect(activity.getStatus("activity-test").workspaceFolderUnreadable).toBeUndefined(),
    );
    expect(retryHistoryCapture).toHaveBeenCalled();
    await activity.stopAll();
  });

  it("keeps rows a missing folder causes out of its status", async () => {
    let hooks!: WorkspaceCaptureHooks;
    const activity = createWorkspaceActivity(vi.fn(), {
      folderCheckMs: 20,
      captureFor: (_workspace, captureHooks) => {
        hooks = captureHooks;
        return {
          shareView: false,
          capture: {
            start: vi.fn(),
            observeFileEvents: vi.fn(),
            settleAndCloseAllLiveSessions: vi.fn(async () => undefined),
            stop: vi.fn(async () => undefined),
          } as never,
        };
      },
    });
    await activity.open(workspace());
    await rm(root, { recursive: true, force: true });
    hooks.onCaptureOutcome("other");
    hooks.onOutsideWriteCopies?.(null, "dohc has not finished opening this workspace.");
    await vi.waitFor(() =>
      expect(activity.getStatus("activity-test").workspaceFolderMissing).toBe(true),
    );
    const missing = activity.getStatus("activity-test");
    expect(missing.historyCaptureFailed).toBeUndefined();
    expect(missing.outsideWriteCopyReadError).toBeNull();
    await activity.stopAll();
  });

  it("keeps the cover while History has not restarted, and lifts it once it records again", async () => {
    let hooks!: WorkspaceCaptureHooks;
    let attempts = 0;
    let recordAgain!: () => void;
    const recording = new Promise<void>((resolve) => {
      recordAgain = resolve;
    });
    const retryHistoryCapture = vi.fn(async () => {
      attempts += 1;
      if (attempts < 3) throw new HistoryStillPausedError([]);
      await recording;
      hooks.onCaptureOutcome(null);
    });
    const activity = createWorkspaceActivity(vi.fn(), {
      folderCheckMs: 20,
      captureFor: (_workspace, captureHooks) => {
        hooks = captureHooks;
        return {
          shareView: false,
          capture: {
            start: vi.fn(),
            observeFileEvents: vi.fn(),
            settleAndCloseAllLiveSessions: vi.fn(async () => undefined),
            stop: vi.fn(async () => undefined),
            retryHistoryCapture,
            listKeptCopies: vi.fn(async () => undefined),
          } as never,
        };
      },
    });
    await activity.open(workspace());
    unopenable.add(root);
    hooks.onCaptureOutcome("other");
    await activity.checkFolderNow("activity-test");

    unopenable.delete(root);
    // Two restarts failed while the folder could be read: the cover stays.
    await vi.waitFor(() => expect(attempts).toBe(3));
    expect(activity.getStatus("activity-test").workspaceFolderUnreadable).toBe(true);
    recordAgain();
    await vi.waitFor(() =>
      expect(activity.getStatus("activity-test").workspaceFolderUnreadable).toBeUndefined(),
    );
    expect(attempts).toBe(3);
    expect(activity.getStatus("activity-test").historyCaptureFailed).toBeUndefined();
    await activity.stopAll();
  });

  // A missing folder that comes back: History, the kept-copy lists and file
  // watching each failed during the outage and read again only afterward.
  function returningFolder(retryHistoryCapture: () => Promise<void>) {
    let hooks!: WorkspaceCaptureHooks;
    let observation!: WorkspaceObservationCallbacks;
    const listKeptCopies = vi.fn(async () => {
      hooks.onOutsideWriteCopies?.([], null);
      hooks.onProtectedCopies?.([], null);
    });
    const retryWatching = vi.fn(async () => observation.degraded(null));
    const activity = createWorkspaceActivity(vi.fn(), {
      folderCheckMs: 20,
      observationFor: (_workspace, callbacks) => {
        observation = callbacks;
        return { ...idleObservation(_workspace, callbacks), retry: retryWatching };
      },
      captureFor: (_workspace, captureHooks) => {
        hooks = captureHooks;
        return {
          shareView: false,
          capture: {
            start: vi.fn(),
            observeFileEvents: vi.fn(),
            settleAndCloseAllLiveSessions: vi.fn(async () => undefined),
            stop: vi.fn(async () => undefined),
            retryHistoryCapture: vi.fn(retryHistoryCapture),
            listKeptCopies,
          } as never,
        };
      },
    });
    const loseFolder = async () => {
      await rm(root, { recursive: true, force: true });
      await vi.waitFor(() =>
        expect(activity.getStatus("activity-test").workspaceFolderMissing).toBe(true),
      );
      hooks.onCaptureOutcome("other");
      observation.degraded("unavailable");
      hooks.onOutsideWriteCopies?.(null, "The folder is gone.");
      hooks.onProtectedCopies?.(null, "The folder is gone.");
    };
    const expectQuiet = () => {
      const status = activity.getStatus("activity-test");
      expect(status.workspaceFolderMissing).toBeUndefined();
      expect(status.historyCaptureFailed).toBeUndefined();
      expect(status.fileObservationFailure).toBeUndefined();
      expect(status.outsideWriteCopyReadError).toBeNull();
      expect(status.protectedCopyReadError).toBeNull();
    };
    // Reading file watching again is a catch-up's last step. Once the
    // catch-up ends, the rows are clear and a new watcher failure shows.
    const expectCaughtUp = async (catchUps: number) => {
      await vi.waitFor(() => expect(retryWatching).toHaveBeenCalledTimes(catchUps));
      expectQuiet();
      observation.degraded("read-failed");
      expect(activity.getStatus("activity-test").fileObservationFailure).toBe("read-failed");
    };
    return { activity, hooks: () => hooks, retryWatching, loseFolder, expectQuiet, expectCaughtUp };
  }

  it("lets a missing folder's cover reload once the folder is back, without the outage's rows", async () => {
    let restarted!: () => void;
    const restart = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          restarted = resolve;
        }),
    );
    const folder = returningFolder(restart);
    await folder.activity.open(workspace());
    await folder.loseFolder();

    await mkdir(root);
    await vi.waitFor(() => expect(restart).toHaveBeenCalledOnce());
    // History has not restarted, yet the cover can reload.
    folder.expectQuiet();
    // A store this build can't open still says so while dohc catches up.
    folder.hooks().onCaptureOutcome("migrated-by-newer-build", "newer");
    expect(folder.activity.getStatus("activity-test").engineStoreRefused).toBe(
      "migrated-by-newer-build",
    );
    folder.hooks().onCaptureOutcome("other");
    folder.expectQuiet();

    folder.hooks().onCaptureOutcome(null);
    restarted();
    await folder.expectCaughtUp(1);
    expect(restart).toHaveBeenCalledOnce();
    await folder.activity.stopAll();
  });

  it("shows what is still wrong once the returned folder's catch-up runs out of tries", async () => {
    let tries = 0;
    let tryAgain!: () => void;
    const secondTry = new Promise<void>((resolve) => {
      tryAgain = resolve;
    });
    const restart = vi.fn(async () => {
      if (++tries === 2) await secondTry;
      throw new HistoryStillPausedError([]);
    });
    const folder = returningFolder(restart);
    await folder.activity.open(workspace());
    await folder.loseFolder();

    await mkdir(root);
    await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(2));
    folder.expectQuiet();
    tryAgain();
    await vi.waitFor(
      () => expect(folder.activity.getStatus("activity-test").historyCaptureFailed).toBe(true),
      { timeout: 5_000 },
    );
    expect(restart).toHaveBeenCalledTimes(15);
    expect(folder.activity.getStatus("activity-test").workspaceFolderMissing).toBeUndefined();
    await folder.activity.stopAll();
  });

  it("reports the folder missing again at once while a catch-up is still running", async () => {
    let restarted!: () => void;
    const restart = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          restarted = resolve;
        }),
    );
    const folder = returningFolder(restart);
    await folder.activity.open(workspace());
    await folder.loseFolder();
    await mkdir(root);
    await vi.waitFor(() => expect(restart).toHaveBeenCalledOnce());

    await rm(root, { recursive: true, force: true });
    await vi.waitFor(() =>
      expect(folder.activity.getStatus("activity-test").workspaceFolderMissing).toBe(true),
    );
    // The overtaken catch-up ends late and must not lift the cover.
    folder.hooks().onCaptureOutcome(null);
    restarted();
    expect(folder.activity.getStatus("activity-test").workspaceFolderMissing).toBe(true);

    await mkdir(root);
    await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(2));
    folder.expectQuiet();
    expect(folder.retryWatching).not.toHaveBeenCalled();
    restarted();
    await folder.expectCaughtUp(1);
    await folder.activity.stopAll();
  });

  it("publishes a store refusal, clears it on recovery, and notifies only on transitions", async () => {
    let hooks: WorkspaceCaptureHooks | null = null;
    const notify = vi.fn();
    const activity = createWorkspaceActivity(notify, {
      captureFor: (_workspace, captureHooks) => {
        hooks = captureHooks;
        return {
          shareView: false,
          capture: {
            start: vi.fn(),
            observeFileEvents: vi.fn(),
            settleAndCloseAllLiveSessions: vi.fn(async () => undefined),
            stop: vi.fn(async () => undefined),
          } as never,
        };
      },
    });
    await activity.open(workspace());
    expect(activity.getStatus("activity-test").engineStoreRefused).toBeUndefined();

    notify.mockClear();
    hooks!.onCaptureOutcome("unsupported-fingerprint");
    const refused = activity.getStatus("activity-test");
    expect(refused.engineStoreRefused).toBe("unsupported-fingerprint");
    expect(refused.historyCaptureFailed).toBe(true);
    expect(notify).toHaveBeenCalledTimes(1);

    hooks!.onCaptureOutcome("unsupported-fingerprint");
    expect(notify).toHaveBeenCalledTimes(1);

    hooks!.onCaptureOutcome(null);
    expect(activity.getStatus("activity-test").engineStoreRefused).toBeUndefined();
    expect(notify).toHaveBeenCalledTimes(2);

    hooks!.onCaptureOutcome("other");
    const otherFailure = activity.getStatus("activity-test");
    expect(otherFailure.historyCaptureFailed).toBe(true);
    expect(otherFailure.engineStoreRefused).toBeNull();
    expect(notify).toHaveBeenCalledTimes(3);
    // Every transition names its workspace — a scope-free notify here would
    // repaint every window.
    for (const call of notify.mock.calls) {
      expect(call).toEqual([{ workspaceId: "activity-test" }]);
    }
    await activity.stopAll();
  });

  it("notifies with pathSetChanged when file observation transitions from healthy to unhealthy", async () => {
    const notify = vi.fn();
    let callbacks!: WorkspaceObservationCallbacks;
    const activity = createPhysicalWorkspaceActivity(notify, {
      observationFor: (_workspace, cb) => {
        callbacks = cb;
        return {
          ready: Promise.resolve(),
          stop: async () => {},
          pulledPaths: async () => {},
          pullStarting: () => {},
          pullFinished: () => {},
          retry: async () => {},
          isHealthy: () => true,
        };
      },
    });
    const state = new WorkspaceActivityState();
    await activity.open(workspace(), state);
    notify.mockClear();

    callbacks.healthChanged?.(false, true);
    expect(notify).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "activity-test",
      pathSetChanged: true,
    });
    await activity.close(workspace(), state);
  });

  it("has windows read the files again when the baseline lands after a home opened without it", async () => {
    vi.useFakeTimers();
    try {
      const notify = vi.fn();
      let readFailed!: () => void;
      const ready = new Promise<void>((resolve) => (readFailed = resolve));
      let healthy = false;
      let callbacks!: WorkspaceObservationCallbacks;
      const activity = createPhysicalWorkspaceActivity(notify, {
        observationFor: (target, observed) => {
          callbacks = observed;
          return { ...idleObservation(target, observed), ready, isHealthy: () => healthy };
        },
      });
      const state = new WorkspaceActivityState();
      const opening = activity.open(workspace(), state);
      await vi.advanceTimersByTimeAsync(5_000);
      await opening;
      notify.mockClear();
      // A first read that fails ends the wait without a baseline.
      readFailed();
      await vi.advanceTimersByTimeAsync(0);
      expect(notify).not.toHaveBeenCalled();
      healthy = true;
      callbacks.healthChanged?.(true, false);
      expect(notify).toHaveBeenCalledExactlyOnceWith({
        workspaceId: "activity-test",
        pathSetChanged: true,
      });
      await activity.close(workspace(), state);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports placeholder handle unhealthy while captureFor is still in flight", async () => {
    let releaseCapture!: () => void;
    const captureGate = new Promise<void>((resolve) => {
      releaseCapture = resolve;
    });
    let healthyDuringCapture: boolean | undefined;
    const state = new WorkspaceActivityState();
    const activity = createPhysicalWorkspaceActivity(() => {}, {
      observationFor: idleObservation,
      captureFor: async () => {
        healthyDuringCapture = state.entry?.handle.isHealthy?.();
        await captureGate;
        return { shareView: false, capture: null };
      },
    });
    const opening = activity.open(workspace(), state);
    await vi.waitFor(() => expect(healthyDuringCapture).toBe(false));
    releaseCapture();
    await opening;
    await activity.close(workspace(), state);
  });
});
