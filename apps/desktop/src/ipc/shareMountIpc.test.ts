import { describe, expect, it, vi } from "vitest";
import { shareMountOperations } from "./shareOperations";
import { registerOperations } from "./operationTable";
import { createShareMountIpcHandlers } from "./shareMountIpc";

interface TestEvent {
  trusted: boolean;
  activeWorkspaceId: string;
  generation: number;
}

const workspace = {
  workspaceId: "workspace-1",
  rootPath: "C:/workspace-1",
};
const workspaceSummary = {
  ...workspace,
  kind: "personal" as const,
  mode: "local-first" as const,
};
const shareId = "11111111-1111-4111-8111-111111111111";

function harness() {
  const handlers = new Map<string, (event: TestEvent, payload: unknown) => Promise<unknown>>();
  const trace: string[] = [];
  let writable = true;
  let activeWorkspaceId = workspace.workspaceId;
  let generation = 1;
  let physicalWorkspace = workspace;
  const commands = {
    mount: vi.fn(async ({ shareCode }: { shareCode: string }) => {
      trace.push(`mount:${shareCode}`);
      return {
        workspace: workspaceSummary,
        mount: {
          shareId,
          label: "alex",
          status: "updated" as const,
          changedPaths: 2,
        },
      };
    }),
    refresh: vi.fn(async (_input: { assertCurrent(): void }) => {
      trace.push("refresh");
      return { results: [] };
    }),
    unmount: vi.fn(async ({ shareId: requested }: { shareId: string }) => {
      trace.push(`unmount:${requested}`);
      return { workspace: workspaceSummary };
    }),
  };
  const dependencies = {
    handle: (
      channel: string,
      handler: (event: TestEvent, payload: unknown) => Promise<unknown>,
    ) => {
      if (handlers.has(channel)) throw new Error(`Duplicate handler: ${channel}`);
      handlers.set(channel, handler);
    },
    assertTrustedSender: (event: TestEvent) => {
      trace.push("trust");
      if (!event.trusted) throw new Error("Untrusted renderer.");
    },
    withActiveWorkspace: async <Result>(
      event: TestEvent,
      workspaceId: string,
      inactiveMessage: string,
      work: (operation: { workspace: typeof workspace; assertCurrent(): void }) => Promise<Result>,
    ) => {
      expect(inactiveMessage).toBe("Share update stopped because this window changed workspaces.");
      trace.push(`operation:${workspaceId}`);
      const admittedGeneration = event.generation;
      const assertCurrent = () => {
        if (
          event.activeWorkspaceId !== workspaceId ||
          event.activeWorkspaceId !== activeWorkspaceId ||
          event.generation !== admittedGeneration ||
          generation !== admittedGeneration
        ) {
          throw new Error(inactiveMessage);
        }
      };
      assertCurrent();
      const result = await work({ workspace: physicalWorkspace, assertCurrent });
      assertCurrent();
      return result;
    },
  };
  registerOperations(
    dependencies,
    shareMountOperations,
    createShareMountIpcHandlers({
      assertWritableWorkspace: () => {
        trace.push("write gate");
        if (!writable) throw new Error("This workspace is read-only.");
      },
      commands,
    }),
  );
  return {
    handlers,
    trace,
    commands,
    setWritable(value: boolean) {
      writable = value;
    },
    setActiveWorkspace(workspaceId: string) {
      activeWorkspaceId = workspaceId;
    },
    retireRenderer() {
      generation += 1;
    },
    setPhysicalWorkspace(next: typeof workspace) {
      physicalWorkspace = next;
    },
    invoke(
      channel: string,
      payload: unknown,
      event = {
        trusted: true,
        activeWorkspaceId: workspace.workspaceId,
        generation: 1,
      },
    ) {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`Missing handler: ${channel}`);
      return handler(event, payload);
    },
  };
}

describe("share mount IPC registration", () => {
  it.each([
    [shareMountOperations.mountShare.channel, { workspaceId: "workspace-2", shareCode: "code" }],
    [shareMountOperations.refreshShareMounts.channel, { workspaceId: "workspace-2" }],
    [shareMountOperations.unmountShare.channel, { workspaceId: "workspace-2", shareId }],
  ])("rejects a foreign workspace payload for %s before its command", async (channel, payload) => {
    const test = harness();
    await expect(test.invoke(channel, payload)).rejects.toThrow(
      "Share update stopped because this window changed workspaces.",
    );
    expect(test.trace).toEqual(["trust", "operation:workspace-2"]);
    for (const command of Object.values(test.commands)) expect(command).not.toHaveBeenCalled();
  });

  it.each(Object.values(shareMountOperations).map((row) => row.channel))(
    "rejects an untrusted sender before parsing %s",
    async (channel) => {
      const test = harness();
      await expect(
        test.invoke(channel, null, {
          trusted: false,
          activeWorkspaceId: workspace.workspaceId,
          generation: 1,
        }),
      ).rejects.toThrow("Untrusted renderer.");
      expect(test.trace).toEqual(["trust"]);
      for (const command of Object.values(test.commands)) expect(command).not.toHaveBeenCalled();
    },
  );
});
