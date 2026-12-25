import { describe, expect, it, vi } from "vitest";
import { workspaceSearchOperations as ops } from "./bridgeContract";
import { registerOperations } from "./operationTable";
import { workspaceSearchHandlers } from "./workspaceSearchIpc";

interface TestEvent {
  sender: {
    id: number;
    isDestroyed(): boolean;
    send(channel: string, payload: unknown): void;
    once(event: "destroyed", listener: () => void): void;
  };
}

function harness() {
  let activeWorkspaceId = "workspace-1";
  let rendererSessionCurrent = true;
  const handlers = new Map<string, (event: TestEvent, payload: unknown) => Promise<unknown>>();
  const workspace = {
    workspaceId: "workspace-1",
    rootPath: "C:/workspace-1",
  };
  const attachmentId = Symbol("workspace-1");
  const signal = new AbortController().signal;
  const owner = {
    start: vi.fn(async () => ({ settled: Promise.resolve() })),
    cancel: vi.fn(),
  };
  const authorizeCancel = vi.fn((_event: TestEvent) => {
    return rendererSessionCurrent;
  });
  const onActivityError = vi.fn();
  const search = workspaceSearchHandlers<TestEvent, typeof workspace>({
    withWorkspaceOperation: async (_event, workspaceId, work) => {
      if (!rendererSessionCurrent || activeWorkspaceId !== workspaceId) {
        throw new Error("Search does not target the open workspace.");
      }
      return work({
        workspace,
        attachmentId,
        signal,
        isCurrent: () => rendererSessionCurrent && activeWorkspaceId === workspace.workspaceId,
      });
    },
    authorizeCancel,
    owner,
    onActivityError,
  });
  registerOperations<typeof ops, TestEvent, unknown>(
    {
      handle: (channel, handler) => {
        handlers.set(channel, handler);
      },
      assertTrustedSender: () => undefined,
      withActiveWorkspace: () => Promise.reject(new Error("Search rows take no workspace guard.")),
    },
    ops,
    search,
  );
  const event: TestEvent = {
    sender: {
      id: 19,
      isDestroyed: () => false,
      send: vi.fn(),
      once: vi.fn(),
    },
  };
  return {
    owner,
    authorizeCancel,
    onActivityError,
    event,
    setActiveWorkspaceId(workspaceId: string) {
      activeWorkspaceId = workspaceId;
    },
    retireRendererSession() {
      rendererSessionCurrent = false;
    },
    invoke: async (channel: string, payload: unknown, invokedEvent = event) =>
      await handlers.get(channel)!(invokedEvent, payload),
  };
}

describe("workspace search IPC registration", () => {
  it("rejects a registered workspace that is not open in the caller", async () => {
    const test = harness();
    test.setActiveWorkspaceId("workspace-2");

    await expect(
      test.invoke(ops.searchWorkspace.channel, {
        workspaceId: "workspace-1",
        searchId: "search-1",
        query: "needle",
      }),
    ).rejects.toThrow("does not target the open workspace");

    expect(test.owner.start).not.toHaveBeenCalled();
  });
});
