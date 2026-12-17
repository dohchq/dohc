// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { AgentThreadLine, AgentThreadLinesEvent } from "../../ipc/bridgeContract";
import { deferred } from "../../testing/deferred";
import { createAgentThreadLinesStore } from "./agentThreadLines";

const line = (state: AgentThreadLine["state"], chatThreadId = "thread-1"): AgentThreadLine => ({
  agentId: "nova",
  chatThreadId,
  questionId: null,
  threadWaiting: false,
  forwardedAtMs: 0,
  state,
  sinceMs: 1_000,
});

function stubDesktop() {
  const listeners = new Set<(event: AgentThreadLinesEvent) => void>();
  const reads: Array<ReturnType<typeof deferred<AgentThreadLinesEvent>>> = [];
  const order: string[] = [];
  const desktop = {
    readAgentThreadLines: vi.fn((_input: { workspaceId: string }) => {
      order.push("read");
      const read = deferred<AgentThreadLinesEvent>();
      reads.push(read);
      return read.promise;
    }),
    onAgentThreadLines: vi.fn((listener: (event: AgentThreadLinesEvent) => void) => {
      order.push("listen");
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
    reads,
    order,
    push: (event: AgentThreadLinesEvent) => {
      for (const listener of [...listeners]) listener(event);
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("drops an older revision and another workspace's event", () => {
  const { push } = stubDesktop();
  const store = createAgentThreadLinesStore("ws-a", vi.fn());
  const changed = vi.fn();
  store.subscribe(changed);
  push({ workspaceId: "ws-a", revision: 4, lines: [line("working")] });
  push({ workspaceId: "ws-a", revision: 3, lines: [line("in-line")] });
  push({ workspaceId: "ws-a", revision: 4, lines: [line("silent")] });
  push({ workspaceId: "ws-b", revision: 9, lines: [line("waiting-in-tool")] });
  expect(store.lines()).toEqual([line("working")]);
  expect(changed).toHaveBeenCalledOnce();
  push({ workspaceId: "ws-a", revision: 5, lines: [] });
  expect(store.lines()).toEqual([]);
});
