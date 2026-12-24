import { join } from "node:path";
import { realpathSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentRunsIpc } from "./agentRunsIpc";
import { CHANNELS } from "./channels";
import { stoppedRunOperations } from "./writeOperations";
import { createRegistryStore, type RegistryEntry } from "../workspaces/registryStore";
import { createWorkspaceAuthorityOwner } from "../workspaces/workspaceAuthorityOwner";
import { RendererWorkspaceSessionOwner } from "../window/rendererWorkspaceSessionOwner";
import { createRendererWorkspaceOperationRunner } from "../window/rendererWorkspaceOperation";
import {
  agentRunsFileName,
  createAgentIntegration,
  AgentIntegrationState,
} from "../agents/AgentIntegration";
import type { ChatDispatchService } from "../agents/chatDispatchService";
import type { LiveAgentDispatchStoreHandle } from "../agents/liveAgentDispatchStore";
import { createTestScratch } from "../workspaces/testTemp";
import { canonicalWorkspaceRoot } from "../workspaces/createWorkspaceFolder";

class Sender {
  #destroyed = false;
  readonly #onDestroyed: Array<() => void> = [];
  constructor(readonly id: number) {}
  isDestroyed() {
    return this.#destroyed;
  }
  once(_event: "destroyed", listener: () => void): this {
    this.#onDestroyed.push(listener);
    return this;
  }
  destroy(): void {
    this.#destroyed = true;
    for (const listener of this.#onDestroyed.splice(0)) listener();
  }
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

const sharedView = {
  shareId: "share",
  granterEmail: null,
  genericChatWritable: false,
  grantedSelector: { paths: [], versionId: null, access: "view" as const },
};

async function harness(shared = false, hooks: { disposeState?: () => void } = {}) {
  const rootPath = canonicalWorkspaceRoot(await createTestScratch("agent-runs-ipc-"));
  const registry = createRegistryStore(join(rootPath, "registry.json"));
  const workspace: RegistryEntry = {
    workspaceId: "workspace-a",
    rootPath,
    kind: "personal",
    mode: "local-first",
    ...(shared ? { shareView: sharedView } : {}),
  };
  registry.register(workspace);
  await mkdir(join(rootPath, "other"));
  registry.register({ ...workspace, workspaceId: "other", rootPath: join(rootPath, "other") });
  const sender = new Sender(7);
  const events: string[] = [];
  const authority = createWorkspaceAuthorityOwner({
    findWorkspace: registry.find,
    canonicalizeRoot: realpathSync.native,
    createState: () => new AgentIntegrationState(),
    ...(hooks.disposeState ? { disposeState: hooks.disposeState } : {}),
  });
  const held = authority.acquire(workspace.workspaceId);
  const physical = {
    ...workspace,
    rootPath: held.binding.canonicalRootPath,
    attachmentId: held.binding.attachmentId,
  };
  held.release();
  const renderers = new RendererWorkspaceSessionOwner<Sender>({
    retirement: {
      retireSender: () => ({
        requiredForAdmission: Promise.resolve(),
        detachedFromAdmission: Promise.resolve(),
      }),
      retireWorkspace: async () => undefined,
    },
  });
  await renderers.open(sender, physical, "document-1");
  const withRendererWorkspaceOperation = createRendererWorkspaceOperationRunner<
    Sender,
    RegistryEntry & { attachmentId: symbol },
    AgentIntegrationState,
    NonNullable<ReturnType<typeof renderers.current>>
  >({
    currentSession: (value) => renderers.current(value),
    withPhysicalOperation: authority.withOperation.bind(authority),
  });
  const ended = vi.fn(() => {
    events.push("ended");
  });
  const setAgentRun = vi.fn(() => undefined);
  let nextRun = 0;
  const integration = createAgentIntegration({
    localPersonId: () => "person-local",
    installId: () => "install-local",
    acquire: (id) => {
      const lease = authority.acquire(id);
      return {
        attachmentId: lease.binding.attachmentId,
        workspaceId: id,
        rootPath: lease.binding.canonicalRootPath,
        state: lease.state,
        assertCurrent: lease.assertCurrent,
        release: lease.release,
        setAgentRun,
      };
    },
    workspaceIds: () => [workspace.workspaceId],
    now: () => 10,
    createId: () => `run-${++nextRun}`,
    onRunEnded: ended,
  });
  cleanups.push(async () => {
    await integration.stopAll();
    await authority.close();
  });
  const requireWorkspace = vi.fn((id: string) => {
    const found = registry.find(id);
    if (!found) throw new Error("unknown workspace");
    return found;
  });
  const requireCapture = vi.fn(async (id: string, _feature: "Chats") => {
    events.push("capture");
    return { workspace: requireWorkspace(id) };
  });
  const ensureOpen = vi.fn(async () => {
    events.push("ensure-open");
  });
  const records = vi.fn<LiveAgentDispatchStoreHandle["store"]["runRecordsForThread"]>(async () => {
    events.push("records");
    return {};
  });
  const runnable = vi.fn((_id: string) => {
    events.push("runnable");
  });
  const idle = vi.fn((_id: string) => {
    events.push("idle");
  });
  const start = vi.fn(async (value: RegistryEntry, agentId: string) => {
    events.push("start-with-activity");
    return integration.startAgentRun(value.workspaceId, agentId);
  });
  const agentYouRun = vi.fn(async (agentId: string) => {
    events.push("agent-you-run");
    return agentId === "terminal" ? { id: agentId } : null;
  });
  const writable = vi.fn((_value: RegistryEntry) => {
    events.push("writable");
  });
  const activity = vi.fn(async (_value: RegistryEntry) => {
    events.push("activity");
  });
  const dispatch = {
    stopAgentRun: vi.fn<ChatDispatchService["stopAgentRun"]>(async () => true),
    dispatchStateForThread: vi.fn<ChatDispatchService["dispatchStateForThread"]>(async () => ({
      liveRunId: "run-1",
      liveTriggerMessageId: null,
      pendingCount: 2,
      paused: true,
    })),
    resumeThreadDispatch: vi.fn<ChatDispatchService["resumeThreadDispatch"]>(async () => {
      events.push("resume");
    }),
    retryStoppedRun: vi.fn<ChatDispatchService["retryStoppedRun"]>(async () => {
      events.push("retry");
      return true;
    }),
    runnerSelfTest: vi.fn<ChatDispatchService["runnerSelfTest"]>(async () => {
      events.push("self-test");
      return { ok: true, detail: "Ready" };
    }),
  };
  const shareAccess = vi.fn((_view: unknown) => "view" as const);
  const config = vi.fn(async (root: string, _access: unknown) => ({
    command: "dohc-mcp",
    args: ["--workspace", root],
    workspacePath: root,
    home: rootPath,
  }));
  const handlers = new Map<string, (event: { sender: Sender }, payload: unknown) => unknown>();
  const detection = vi.fn(async (_root: string, _signal?: AbortSignal) => []);
  const registrations = createAgentRunsIpc({
    detectAgentTools: detection,
    registerHandler: (channel, handler) => {
      if (handlers.has(channel)) throw new Error("duplicate registration");
      handlers.set(channel, handler);
    },
    assertTrustedSender: (event: { sender: Sender }) => {
      if (event.sender.id === -1) throw new Error("untrusted");
    },
    withRendererWorkspaceOperation,
    requireEngineCapture: requireCapture,
    linkedChatStoreFor: () => ({ ensureOpen }),
    agentDispatchStoreHandleFor: () => ({ store: { runRecordsForThread: records } }),
    assertAgentRunnableWorkspace: runnable,
    assertChatRunnerIdle: idle,
    startAgentRunWithWorkspaceActivity: start,
    agentYouRun,
    agentIntegration: integration,
    mcpShareAccessOf: shareAccess,
    mcpConfigFor: config,
    senderWorkspaceAuthority: {
      withActiveWorkspace: (value, id, subject, work) =>
        withRendererWorkspaceOperation(
          value,
          id,
          `The ${subject} does not target the active workspace. Open the workspace and try again.`,
          async () => work(),
        ),
    },
    chatDispatchService: dispatch,
    assertWritableWorkspace: writable,
    openWorkspaceActivity: activity,
  });
  registrations.registerChatRunRecords();
  const groupSizes = [handlers.size];
  registrations.registerAgentRuns();
  groupSizes.push(handlers.size);
  const invoke = (
    channel: string,
    payload: unknown = {
      workspaceId: workspace.workspaceId,
      ...(channel === CHANNELS.startAgentRun ? { agentId: "terminal" } : {}),
    },
    value = sender,
  ) =>
    Promise.resolve().then(() => {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`unregistered: ${channel}`);
      return handler({ sender: value }, payload);
    });
  return {
    workspace,
    registry,
    physical,
    sender,
    authority,
    renderers,
    events,
    integration,
    ended,
    setAgentRun,
    requireWorkspace,
    requireCapture,
    ensureOpen,
    records,
    runnable,
    idle,
    start,
    agentYouRun,
    writable,
    activity,
    dispatch,
    shareAccess,
    config,
    detection,
    handlers,
    groupSizes,
    invoke,
    durableRuns: async () =>
      JSON.parse(
        await readFile(
          join(rootPath, ".dohc", "agent-runs", agentRunsFileName("install-local")),
          "utf8",
        ),
      ),
    switchWorkspace: async () => {
      const other = { ...physical, workspaceId: "workspace-b", attachmentId: Symbol("other") };
      await renderers.open(sender, other, "document-1");
    },
  };
}

const { retryStoppedRun } = stoppedRunOperations;

const channels = [
  CHANNELS.chatRunRecordsForThread,
  CHANNELS.detectAgentTools,
  CHANNELS.startAgentRun,
  CHANNELS.endAgentRun,
  CHANNELS.getAgentRunStatus,
  CHANNELS.getMcpConfig,
  CHANNELS.stopAgentRun,
  CHANNELS.chatDispatchStateForThread,
  CHANNELS.resumeThreadDispatch,
  retryStoppedRun.channel,
  CHANNELS.runnerSelfTest,
];

describe("agent run IPC registrations", () => {
  it("registers each original group and rejects untrusted callers before parsing", async () => {
    const h = await harness();
    expect(h.groupSizes).toEqual([1, 11]);
    expect([...h.handlers.keys()]).toEqual(channels);
    for (const channel of channels)
      await expect(h.invoke(channel, null, new Sender(-1))).rejects.toThrow("untrusted");
    expect(h.requireWorkspace).not.toHaveBeenCalled();
  });

  it.each(["default", "gone"])(
    "refuses a run for %s, which names no agent you run, before recording one",
    async (agentId) => {
      const h = await harness();
      await expect(
        h.invoke(CHANNELS.startAgentRun, { workspaceId: "workspace-a", agentId }),
      ).rejects.toThrow("this agent isn't one you run");
      expect(h.start).not.toHaveBeenCalled();
      expect(h.setAgentRun).not.toHaveBeenCalled();
      expect((await h.integration.getAgentRunStatus("workspace-a")).activeRun).toBeNull();
    },
  );

  it("tells the window where a damaged run history went", async () => {
    const h = await harness();
    const record = {
      id: "run-1",
      startedAt: 10,
      agentId: "terminal",
      onBehalfOf: "person-local",
      status: "running" as const,
      incarnation: "app",
    };
    h.start.mockResolvedValueOnce({ ...record, damagedHistory: ".dohc/agent-runs/a.json.damaged" });
    await expect(
      h.invoke(CHANNELS.startAgentRun, { workspaceId: "workspace-a", agentId: "terminal" }),
    ).resolves.toMatchObject({ damagedHistory: ".dohc/agent-runs/a.json.damaged" });
  });

  it("rejects a stop from another renderer before dispatch", async () => {
    const h = await harness();
    await expect(
      h.invoke(
        CHANNELS.stopAgentRun,
        { workspaceId: "workspace-a", runId: "run-1" },
        new Sender(8),
      ),
    ).rejects.toThrow("Agent run stop");
    expect(h.dispatch.stopAgentRun).not.toHaveBeenCalled();
  });
});
