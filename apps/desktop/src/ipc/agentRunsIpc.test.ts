import { join } from "node:path";
import { realpathSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyRendererRetirement } from "../testing/emptyRendererRetirement";
import { createAgentRunsIpc } from "./agentRunsIpc";
import { CHANNELS } from "./channels";
import { stoppedRunOperations } from "./writeOperations";
import { createRegistryStore, type RegistryEntry } from "../workspaces/registryStore";
import { createWorkspaceAuthorityOwner } from "../workspaces/workspaceAuthorityOwner";
import { RendererWorkspaceSessionOwner } from "../window/rendererWorkspaceSessionOwner";
import { createRendererWorkspaceOperationRunner } from "../window/rendererWorkspaceOperation";
import { createTestScratch } from "../workspaces/testTemp";
import { canonicalWorkspaceRoot } from "../workspaces/createWorkspaceFolder";

class Sender {
  constructor(readonly id: number) {}
  isDestroyed() {
    return false;
  }
  once() {
    return this;
  }
}

function unexpected(): never {
  throw new Error("Refused operation reached a downstream service");
}
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function harness() {
  const rootPath = canonicalWorkspaceRoot(await createTestScratch("agent-runs-ipc-"));
  const registry = createRegistryStore(join(rootPath, "registry.json"));
  const workspace: RegistryEntry = {
    workspaceId: "workspace-a",
    rootPath,
    kind: "personal",
    mode: "local-first",
  };
  registry.register(workspace);
  const sender = new Sender(7);
  const authority = createWorkspaceAuthorityOwner({
    findWorkspace: registry.find,
    canonicalizeRoot: realpathSync.native,
    createState: () => ({}),
  });
  const held = authority.acquire(workspace.workspaceId);
  const physical = {
    ...workspace,
    rootPath: held.binding.canonicalRootPath,
    attachmentId: held.binding.attachmentId,
  };
  held.release();
  const renderers = new RendererWorkspaceSessionOwner<Sender>({
    retirement: emptyRendererRetirement,
  });
  await renderers.open(sender, physical, "document-1");
  const withRendererWorkspaceOperation = createRendererWorkspaceOperationRunner<
    Sender,
    RegistryEntry & { attachmentId: symbol },
    object,
    NonNullable<ReturnType<typeof renderers.current>>
  >({
    currentSession: (value) => renderers.current(value),
    withPhysicalOperation: authority.withOperation.bind(authority),
  });
  cleanups.push(() => authority.close());
  const start = vi.fn(unexpected);
  const stopAgentRun = vi.fn(unexpected);
  const requireCapture = vi.fn(unexpected);
  const handlers = new Map<string, (event: { sender: Sender }, payload: unknown) => unknown>();
  const registrations = createAgentRunsIpc({
    detectAgentTools: unexpected,
    registerHandler: (channel, handler) => {
      if (handlers.has(channel)) throw new Error("duplicate registration");
      handlers.set(channel, handler);
    },
    assertTrustedSender: (event: { sender: Sender }) => {
      if (event.sender.id === -1) throw new Error("untrusted");
    },
    withRendererWorkspaceOperation,
    requireEngineCapture: requireCapture,
    linkedChatStoreFor: unexpected,
    agentDispatchStoreHandleFor: unexpected,
    assertAgentRunnableWorkspace: () => undefined,
    assertChatRunnerIdle: () => undefined,
    startAgentRunWithWorkspaceActivity: start,
    agentYouRun: async (id) => (id === "terminal" ? { id } : null),
    agentIntegration: { endAgentRun: unexpected, getAgentRunStatus: unexpected },
    mcpShareAccessOf: unexpected,
    mcpConfigFor: unexpected,
    chatDispatchService: {
      stopAgentRun,
      dispatchStateForThread: unexpected,
      resumeThreadDispatch: unexpected,
      retryStoppedRun: unexpected,
      runnerSelfTest: unexpected,
    },
    assertWritableWorkspace: unexpected,
    openWorkspaceActivity: unexpected,
  });
  registrations.registerAgentRuns();
  const invoke = (channel: string, payload: unknown, value = sender) =>
    Promise.resolve().then(() => {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`unregistered: ${channel}`);
      return handler({ sender: value }, payload);
    });
  return { handlers, invoke, start, stopAgentRun, requireCapture };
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
  it("registers the run channels and rejects untrusted callers before parsing", async () => {
    const h = await harness();
    expect(new Set(h.handlers.keys())).toEqual(new Set(channels));
    for (const channel of channels)
      await expect(h.invoke(channel, null, new Sender(-1))).rejects.toThrow("untrusted");
    expect(h.requireCapture).not.toHaveBeenCalled();
  });

  it("refuses a run for an agent you don't run, before recording one", async () => {
    const h = await harness();
    await expect(
      h.invoke(CHANNELS.startAgentRun, { workspaceId: "workspace-a", agentId: "gone" }),
    ).rejects.toThrow("this agent isn't one you run");
    expect(h.start).not.toHaveBeenCalled();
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
    expect(h.stopAgentRun).not.toHaveBeenCalled();
  });
});
