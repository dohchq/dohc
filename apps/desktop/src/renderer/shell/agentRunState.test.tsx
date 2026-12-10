// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentRunStateEvent } from "../../ipc/bridgeContract";
import { deferred } from "../../testing/deferred";
import { useAgentRunState } from "./agentRunState";

function stubDesktop() {
  const listeners = new Set<(event: AgentRunStateEvent) => void>();
  const reads = new Map<string, ReturnType<typeof deferred<AgentRunStateEvent>>>();
  const desktop = {
    readAgentRunState: vi.fn(({ workspaceId }: { workspaceId: string }) => {
      const read = deferred<AgentRunStateEvent>();
      reads.set(workspaceId, read);
      return read.promise;
    }),
    onAgentRunState: vi.fn((listener: (event: AgentRunStateEvent) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }),
  };
  vi.stubGlobal("dohcDesktop", desktop);
  return {
    desktop,
    listeners,
    answer: async (event: AgentRunStateEvent) => {
      await act(async () => {
        reads.get(event.workspaceId)!.resolve(event);
        await Promise.resolve();
      });
    },
    push: (event: AgentRunStateEvent) =>
      act(() => {
        for (const listener of [...listeners]) listener(event);
      }),
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("never paints a slow answer for the last workspace", async () => {
  const { listeners, answer } = stubDesktop();
  const { result, rerender } = renderHook(
    ({ workspaceId }: { workspaceId: string }) => useAgentRunState(workspaceId, true, vi.fn()),
    { initialProps: { workspaceId: "ws-a" } },
  );
  rerender({ workspaceId: "ws-b" });
  await answer({ workspaceId: "ws-b", revision: 0, active: false });
  await answer({ workspaceId: "ws-a", revision: 7, active: true });
  expect(result.current.active).toBe(false);
  expect(listeners.size).toBe(1);
});

it("reports a failed read with a retry while the workspace shows, and not after", async () => {
  const { desktop, answer } = stubDesktop();
  const failure = new Error("main refused");
  desktop.readAgentRunState.mockRejectedValueOnce(failure);
  const onReadError = vi.fn();
  const { result, unmount } = renderHook(() => useAgentRunState("ws-a", true, onReadError));
  await vi.waitFor(() => expect(onReadError).toHaveBeenCalledOnce());
  const [cause, retry] = onReadError.mock.calls[0] as [unknown, () => void];
  expect(cause).toBe(failure);
  act(() => retry());
  await answer({ workspaceId: "ws-a", revision: 2, active: true });
  expect(result.current.active).toBe(true);

  unmount();
  retry();
  expect(desktop.readAgentRunState).toHaveBeenCalledTimes(2);
  expect(onReadError).toHaveBeenCalledOnce();
});
