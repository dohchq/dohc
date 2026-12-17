import { describe, expect, it, vi } from "vitest";
import {
  AUTOMATION_NO_RUNNER,
  wakeAgent,
  type AgentWakeDependencies,
  type WokenAgent,
} from "./automationAgentWake";
import { type AutomationChatMessage } from "@dohc/automation-executor/automation-chat";

const message: AutomationChatMessage = {
  target: { kind: "agent" },
  effectId: "atc_1/h/0/wake",
  messageId: "message-auto-1",
  threadId: "thread-auto-wake",
  automation: { automationId: "collection:Tasks#ask", name: "Ask my agent", depth: 1 },
  body: "Plan the trip",
};

function dependencies(overrides: Partial<AgentWakeDependencies> = {}) {
  return {
    posted: vi.fn(async (_messageId: string) => null),
    readyAgent: vi.fn(async (): Promise<WokenAgent | null> => ({ id: "codex", name: "Codex" })),
    agentChannelId: vi.fn(async () => "agent-channel"),
    threadExists: vi.fn(async () => false),
    start: vi.fn(async () => undefined),
    send: vi.fn(async () => undefined),
    recordTrigger: vi.fn(async () => true),
    scan: vi.fn(),
    ...overrides,
  };
}

describe("waking a person's agent", () => {
  it("fails before writing when no agent runner is set up", async () => {
    const wake = dependencies({ readyAgent: vi.fn(async () => null) });
    await expect(wakeAgent(wake, message)).rejects.toThrow(AUTOMATION_NO_RUNNER);
    expect(wake.start).not.toHaveBeenCalled();
    expect(wake.recordTrigger).not.toHaveBeenCalled();
  });
});

it("keeps a background wake open until dispatch has scanned its trigger", async () => {
  const scanned = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const wake = dependencies({
    scan: () => {
      entered.resolve();
      return scanned.promise;
    },
  });
  let done = false;
  const run = wakeAgent(wake, message).then(() => {
    done = true;
  });
  await entered.promise;
  expect(done).toBe(false);
  scanned.resolve();
  await run;
  expect(done).toBe(true);
});
