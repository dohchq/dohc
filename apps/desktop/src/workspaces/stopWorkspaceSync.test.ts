import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { VersionedLiveAdapter, type Request, type Response } from "@dohc/workspace-engine-client";
import {
  EngineWorkspaceSessions,
  type EngineDaemonClient,
} from "@dohc/workspace-engine-client/daemon";
import { RelayConfiguredDaemonClientSource, RelayTransportRouteGuard } from "./engineRelayClient";
import { createRegistryStore } from "./registryStore";
import { workspaceSyncPauseStatus } from "@dohc/workspace-contracts/workspace-sync";
import { createWorkspaceSyncStop } from "./stopWorkspaceSync";
import {
  createWorkspaceActivity,
  WorkspaceActivityState,
  type ActivityWorkspace,
} from "./workspaceActivity";
import { idleObservation } from "./workspaceActivity.testSupport";
import { createTestScratch } from "./testTemp";

const remote = { serverUrl: "https://server.test", ownerUserId: "owner" };

class PullDaemon implements EngineDaemonClient {
  async sendRequest(request: Request): Promise<Response> {
    switch (request.method) {
      case "workspace.open":
        return { id: request.id, result: { workspace: "handle" } };
      case "workspace.close":
        return { id: request.id, result: { closed: true } };
      case "sync.collectionsWaiting":
        return { id: request.id, result: { waiting: false } };
      default:
        throw new Error(`unexpected engine request: ${request.method}`);
    }
  }
  close(): void {}
}

async function fixture() {
  const rootPath = await createTestScratch("stop-workspace-sync-");
  const registryPath = join(rootPath, "registry.json");
  const store = createRegistryStore(registryPath);
  const workspace: ActivityWorkspace = {
    workspaceId: "workspace",
    rootPath,
    kind: "personal",
    mode: "local-first",
    attachmentId: Symbol("workspace"),
  };
  store.register({ ...workspace, remote });
  const steps: string[] = [];
  const settle = vi.fn<() => Promise<() => void>>(async () => {
    steps.push("settle");
    return () => {};
  });
  const engineStop = vi.fn(async () => {
    steps.push("engine-stop");
  });
  const engineStart = vi.fn(async () => {
    steps.push("engine-start");
  });
  const watcherStop = vi.fn(async () => {
    steps.push("watcher-stop");
  });
  const daemon = new PullDaemon();
  const sessions = new EngineWorkspaceSessions(
    new RelayConfiguredDaemonClientSource(
      { currentClient: () => daemon },
      new RelayTransportRouteGuard(),
      (id) => !store.find(id)?.remote,
    ),
    { transportRebindAttempts: 1 },
  );
  const reads: Promise<boolean>[] = [];
  const service = createWorkspaceActivity(vi.fn(), {
    collectionsWaitingFor: (engineWorkspace) => {
      const read = sessions.run(engineWorkspace, ({ client, workspace: handle }) =>
        new VersionedLiveAdapter(client, handle, {
          workspaceId: engineWorkspace.workspaceId,
        }).collectionsWaiting(),
      );
      reads.push(read);
      return read;
    },
    observationFor: (_workspace, callbacks) => ({
      ...idleObservation(workspace, callbacks),
      stop: watcherStop,
    }),
    cloudStateFor: () => {
      const entry = store.find(workspace.workspaceId)!;
      return {
        syncPause: entry.syncPause
          ? workspaceSyncPauseStatus(entry.syncPause, "local-person")
          : undefined,
      };
    },
    engineFor: () =>
      store.find(workspace.workspaceId)?.remote
        ? ({
            start: engineStart,
            stop: engineStop,
            queueSync: vi.fn(),
            snapshot: () => ({}),
          } as never)
        : null,
    captureFor: () => ({
      shareView: false,
      capture: {
        setActiveAgentRun: async () => {},
        observeFileEvents: () => {},
        start: () => {},
        stop: async () => {
          steps.push("capture-stop");
        },
        settleAndCloseLiveSessionsForSyncPause: settle,
        settleAndCloseAllLiveSessions: settle,
      } as never,
    }),
  });
  const state = new WorkspaceActivityState();
  await service.open(workspace, state);
  // The answer the open asked for in the background.
  await reads[0];
  steps.length = 0;
  // As in the app, closing the relay closes the workspace's engine sessions.
  const closeRelay = vi.fn(async () => {
    steps.push("relay-close");
    await sessions.closeWorkspace(workspace);
  });
  const pauseRemote = vi.fn(
    (id: string, pause: import("@dohc/workspace-contracts/workspace-sync").WorkspaceSyncPause) => {
      steps.push("pause");
      store.pauseRemote(id, pause);
    },
  );
  const stop = createWorkspaceSyncStop({
    closeActivity: () => service.close(workspace, state, { notify: false, preserveAgentRun: true }),
    closeRelay,
    openActivity: () => service.open(workspace, state),
    collectionsWaiting: () => service.readCollectionsWaiting(workspace, state),
    notify: () => {
      steps.push("notify");
    },
    person: async () => ({ kind: "person", personId: "local-person" }),
    cleanupFailed: vi.fn(),
    nowMs: () => 42,
    pauseStatus: (pause) => workspaceSyncPauseStatus(pause, "local-person"),
    withOwnerHostPaused: async (work) => {
      steps.push("host-pause");
      try {
        return await work();
      } finally {
        steps.push("host-resume");
      }
    },
    prepare: () => service.prepareSyncPause(workspace, state),
    resume: () => service.enableCloud(workspace, state),
    pauseRemote,
    status: () => service.getStatus(workspace, state),
    reopenFailed: () => service.recordSyncPauseReopenFailed(workspace, state),
  });
  const operation = () => ({
    get workspace() {
      return { ...store.find(workspace.workspaceId)!, attachmentId: workspace.attachmentId };
    },
    assertCurrent() {},
  });
  return {
    workspace,
    store,
    registryPath,
    steps,
    pauseRemote,
    service,
    state,
    stop,
    operation,
  };
}

describe("stop one workspace's sync", () => {
  it("settles before saving a durable pause and reopens local capture", async () => {
    const h = await fixture();
    const result = await h.stop(h.operation());
    expect(result).toMatchObject({
      workspaceId: "workspace",
      workspaceSynced: false,
      syncPause: { atMs: 42, author: { kind: "person", personId: "local-person", self: true } },
      status: { state: "synced", pendingChangeCount: 0 },
    });
    expect(h.steps.indexOf("settle")).toBeLessThan(h.steps.indexOf("engine-stop"));
    expect(h.steps.indexOf("settle")).toBeLessThan(h.steps.indexOf("pause"));
    expect(h.steps.indexOf("pause")).toBeLessThan(h.steps.indexOf("relay-close"));
    expect(h.service.isOpen(h.state)).toBe(true);
    const persisted = createRegistryStore(h.registryPath).find("workspace");
    expect(persisted).toMatchObject({
      pausedRemote: remote,
      syncPause: { atMs: 42, author: { kind: "person", personId: "local-person" } },
    });
    expect(persisted?.syncPause?.author).not.toHaveProperty("displayName");
    expect(persisted?.syncPause?.author).not.toHaveProperty("self");
    expect(persisted?.remote).toBeUndefined();
    await h.service.close(h.workspace, h.state);
  });

  it("refuses a received share before touching sessions or sync", async () => {
    const h = await fixture();
    const operation = {
      ...h.operation(),
      workspace: {
        ...h.operation().workspace,
        shareView: {
          shareId: "received",
          granterEmail: null,
          genericChatWritable: false,
          grantedSelector: { paths: ["note.md"], versionId: null, access: "edit" as const },
        } as import("./registryStore").RegistryEntry["shareView"],
      },
    };
    await expect(h.stop(operation)).rejects.toThrow("received share");
    expect(h.steps).toEqual([]);
    expect(h.pauseRemote).not.toHaveBeenCalled();
    expect(h.store.find("workspace")?.remote).toEqual(remote);
    await h.service.close(h.workspace, h.state);
  });

  it("refuses a home whose first download hasn't finished, and says how to finish it", async () => {
    const h = await fixture();
    const operation = {
      ...h.operation(),
      workspace: { ...h.operation().workspace, joinBootstrapPending: true as const },
    };
    await expect(h.stop(operation)).rejects.toThrow(
      "If the download stopped, choose this home, then Finish download.",
    );
    expect(h.steps).toEqual([]);
    expect(h.pauseRemote).not.toHaveBeenCalled();
    await h.service.close(h.workspace, h.state);
  });
});
