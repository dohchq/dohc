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
import { deferred } from "../testing/deferred";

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
const threadPayload = { workspaceId: "workspace-a", threadId: "thread-1" };

describe("agent run IPC registrations", () => {
  it.each([
    CHANNELS.startAgentRun,
    CHANNELS.endAgentRun,
    CHANNELS.getAgentRunStatus,
    CHANNELS.getMcpConfig,
    CHANNELS.runnerSelfTest,
    CHANNELS.chatRunRecordsForThread,
    CHANNELS.chatDispatchStateForThread,
    CHANNELS.resumeThreadDispatch,
    retryStoppedRun.channel,
  ])("binds %s to the sender before calling services", async (channel) => {
    const h = await harness();
    const end = vi.spyOn(h.integration, "endAgentRun");
    const status = vi.spyOn(h.integration, "getAgentRunStatus");
    const input = {
      workspaceId: "workspace-a",
      ...(channel === CHANNELS.endAgentRun || channel === retryStoppedRun.channel
        ? { runId: "run-1" }
        : {}),
      ...(channel === CHANNELS.runnerSelfTest ? { agentId: "default" } : {}),
      ...(channel === CHANNELS.startAgentRun ? { agentId: "terminal" } : {}),
      ...(channel === CHANNELS.chatRunRecordsForThread ||
      channel === CHANNELS.chatDispatchStateForThread ||
      channel === CHANNELS.resumeThreadDispatch ||
      channel === retryStoppedRun.channel
        ? { threadId: "thread-1" }
        : {}),
    };
    if (channel === CHANNELS.endAgentRun) await h.invoke(CHANNELS.startAgentRun);
    await h.invoke(channel, input);
    const services = [
      h.requireWorkspace,
      h.requireCapture,
      h.ensureOpen,
      h.records,
      h.runnable,
      h.idle,
      h.start,
      h.agentYouRun,
      end,
      status,
      h.shareAccess,
      h.config,
      h.writable,
      h.activity,
      ...Object.values(h.dispatch),
    ];
    services.forEach((service) => service.mockClear());
    await expect(h.invoke(channel, { ...input, workspaceId: "other" })).rejects.toThrow(
      channel === retryStoppedRun.channel ? retryStoppedRun.inactiveMessage : "no longer active",
    );
    services.forEach((service) => expect(service).not.toHaveBeenCalled());
  });

  it("registers each original group and rejects untrusted callers before parsing", async () => {
    const h = await harness();
    expect(h.groupSizes).toEqual([1, 11]);
    expect([...h.handlers.keys()]).toEqual(channels);
    for (const channel of channels)
      await expect(h.invoke(channel, null, new Sender(-1))).rejects.toThrow("untrusted");
    expect(h.requireWorkspace).not.toHaveBeenCalled();
  });

  it("cancels admitted detection when its authority retires and disposes only after detection drains", async () => {
    const order: string[] = [];
    const h = await harness(false, {
      disposeState: () => {
        order.push("disposed");
      },
    });
    const entered = deferred<void>();
    const drain = deferred<void>();
    const cancellation = new Error("Agent detection was cancelled.");
    let removeAbortListener = (): void => undefined;
    h.detection.mockImplementation((_root, signal) => {
      if (signal) {
        const onAbort = (): void => {
          order.push("cancelled");
        };
        if (signal.aborted) onAbort();
        else {
          signal.addEventListener("abort", onAbort, { once: true });
          removeAbortListener = () => signal.removeEventListener("abort", onAbort);
        }
      }
      entered.resolve();
      return drain.promise.then(() => {
        order.push("drained");
        throw cancellation;
      });
    });
    const outcome = h.invoke(CHANNELS.detectAgentTools).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    let closing: Promise<void> | undefined;
    try {
      await entered.promise;
      closing = h.authority.invalidate(h.workspace.workspaceId);
      expect([...order]).toEqual(["cancelled"]);
    } finally {
      drain.resolve();
      removeAbortListener();
      await Promise.allSettled([outcome, ...(closing ? [closing] : [])]);
    }
    expect(await outcome).toBe(cancellation);
    await closing;
    expect(order).toEqual(["cancelled", "drained", "disposed"]);
  });

  it("rejects malformed payloads before workspace or session work", async () => {
    const h = await harness();
    for (const channel of channels) await expect(h.invoke(channel, null)).rejects.toThrow();
    expect(h.requireWorkspace).not.toHaveBeenCalled();
  });

  it("opens linked chats before reading run records and projects only public fields", async () => {
    const h = await harness();
    const reached = deferred<void>();
    const release = deferred<void>();
    h.ensureOpen.mockImplementation(async () => {
      reached.resolve();
      await release.promise;
    });
    h.records.mockResolvedValue({
      message: {
        workspaceId: "workspace-a",
        runId: "run-1",
        threadId: "thread-1",
        triggerMessageId: "message",
        agentId: "default",
        command: "echo hi",
        startedAtMs: 0,
        endedAtMs: 0,
        exitCode: 0,
        logPath: "",
        failureReason: "internal",
        failureHandled: true,
      },
      pending: {
        workspaceId: "workspace-a",
        runId: "run-2",
        threadId: "thread-1",
        triggerMessageId: "pending",
        agentId: "default",
        command: "echo later",
        startedAtMs: 1,
        logPath: "logs/run-2.txt",
        failureHandled: false,
      },
    });
    const pending = h.invoke(CHANNELS.chatRunRecordsForThread, threadPayload);
    try {
      await reached.promise;
      expect(h.records).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await Promise.allSettled([pending]);
    }
    await expect(pending).resolves.toEqual({
      runs: {
        message: {
          runId: "run-1",
          threadId: "thread-1",
          triggerMessageId: "message",
          command: "echo hi",
          startedAtMs: 0,
          endedAtMs: 0,
          exitCode: 0,
        },
        pending: {
          runId: "run-2",
          threadId: "thread-1",
          triggerMessageId: "pending",
          command: "echo later",
          startedAtMs: 1,
          logPath: "logs/run-2.txt",
        },
      },
    });
    expect(h.requireCapture).toHaveBeenCalledWith("workspace-a", "Chats");
    expect(h.records).toHaveBeenCalledWith("workspace-a", "thread-1", { limit: 200 });
  });

  it.each(["runnable", "idle"] as const)(
    "refuses a start at the %s gate before recording a run",
    async (gate) => {
      const h = await harness();
      h[gate].mockImplementation(() => {
        throw new Error("start refused");
      });
      await expect(h.invoke(CHANNELS.startAgentRun)).rejects.toThrow("start refused");
      expect(h.start).not.toHaveBeenCalled();
      expect(h.setAgentRun).not.toHaveBeenCalled();
      expect((await h.integration.getAgentRunStatus("workspace-a")).activeRun).toBeNull();
    },
  );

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

  it("requires capture for dispatch state and writable admission for resume", async () => {
    const h = await harness();
    await expect(h.invoke(CHANNELS.chatDispatchStateForThread, threadPayload)).resolves.toEqual({
      liveRunId: "run-1",
      liveTriggerMessageId: null,
      pendingCount: 2,
      paused: true,
    });
    expect(h.requireCapture).toHaveBeenCalledWith("workspace-a", "Chats");
    expect(h.dispatch.dispatchStateForThread).toHaveBeenCalledWith(
      "workspace-a",
      "thread-1",
      [],
      [],
    );
    h.events.length = 0;
    h.writable.mockImplementationOnce(() => {
      throw new Error("read-only");
    });
    await expect(h.invoke(CHANNELS.resumeThreadDispatch, threadPayload)).rejects.toThrow(
      "read-only",
    );
    expect(h.dispatch.resumeThreadDispatch).not.toHaveBeenCalled();
    h.events.length = 0;
    await h.invoke(CHANNELS.resumeThreadDispatch, threadPayload);
    expect(h.events).toEqual(["capture", "writable", "resume"]);
    expect(h.dispatch.resumeThreadDispatch).toHaveBeenCalledWith("workspace-a", "thread-1");
  });
});
