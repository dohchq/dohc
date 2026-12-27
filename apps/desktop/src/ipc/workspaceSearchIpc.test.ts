import { expect, it, vi } from "vitest";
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

it("passes the requesting window and workspace to the guard and refuses the search before it starts", async () => {
  const handlers = new Map<string, (event: TestEvent, payload: unknown) => Promise<unknown>>();
  const refusal = new Error("Search does not target the open workspace.");
  const withWorkspaceOperation = vi.fn(async () => {
    throw refusal;
  });
  const start = vi.fn();
  const search = workspaceSearchHandlers({
    withWorkspaceOperation,
    authorizeCancel: () => false,
    owner: { start, cancel: vi.fn() },
    onActivityError: vi.fn(),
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
  await expect(
    handlers.get(ops.searchWorkspace.channel)!(event, {
      workspaceId: "workspace-1",
      searchId: "search-1",
      query: "needle",
    }),
  ).rejects.toBe(refusal);
  expect(withWorkspaceOperation).toHaveBeenCalledWith(event, "workspace-1", expect.any(Function));
  expect(start).not.toHaveBeenCalled();
});
