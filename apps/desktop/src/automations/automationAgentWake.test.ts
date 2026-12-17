import { rm } from "node:fs/promises";
import type { EngineWorkspaceSessions } from "@dohc/workspace-engine-client/daemon";
import { describe, expect, it, vi } from "vitest";
import {
  AUTOMATION_NO_RUNNER,
  wakeAgent,
  type AgentWakeDependencies,
  type WokenAgent,
} from "./automationAgentWake";
import {
  automationAgentWakeThreadId,
  type AutomationChatMessage,
} from "@dohc/automation-executor/automation-chat";
import { createLiveLinkedChatStore } from "../workspaces/liveLinkedChatStore";
import { createTestScratch } from "../workspaces/testTemp";
import { requireEngineBinaryOrSkip } from "../testing/engineBinary";
import {
  createRealDaemonLifecycle,
  createRealDaemonWorkspaceSessions,
  REAL_DAEMON_TEST_TIMEOUT_MS,
} from "../testing/realDaemonWorkspaceSessions";

const engine = requireEngineBinaryOrSkip();

const message: AutomationChatMessage = {
  target: { kind: "agent" },
  effectId: "atc_1/h/0/wake",
  messageId: "message-auto-1",
  threadId: "thread-auto-wake",
  automation: { automationId: "collection:Tasks#ask", name: "Ask my agent", depth: 1 },
  body: "Plan the trip",
};

const codexThread = automationAgentWakeThreadId("collection:Tasks#ask", "codex");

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
  // The engine keeps an own-thread start out of the conversation it would join.
  it.skipIf(engine.missing)(
    "keeps the wake in its own thread when the agent DM's conversation already exists",
    async () => {
      const root = await createTestScratch("dohc-agent-wake-");
      const lifecycle = createRealDaemonLifecycle({ command: engine.require() });
      let sessions: EngineWorkspaceSessions | null = null;
      try {
        await lifecycle.start();
        sessions = createRealDaemonWorkspaceSessions(lifecycle);
        const store = createLiveLinkedChatStore({ workspaceId: "ws", rootPath: root }, sessions);
        const channelId = (
          await store.ensureAgentChannel({ workspaceId: "ws", agentId: "codex", name: "Codex" })
        ).id;
        const person = {
          authorActorKey: null,
          workspaceId: "ws",
          channelId,
          author: { kind: "human" as const, displayName: "Sam" },
        };
        const conversation = (await store.startChannelThread({ ...person, body: "Hello" })).thread
          .id;
        const recorded = vi.fn(async () => true);
        await wakeAgent(
          dependencies({
            agentChannelId: async () => channelId,
            start: async ({ message: wake, ownThread }) =>
              store.startChannelThread({
                ...person,
                threadId: wake.threadId,
                title: wake.automation.name,
                body: wake.body,
                ownThread,
              }),
            recordTrigger: recorded,
          }),
          message,
        );

        expect(recorded).toHaveBeenCalledWith({
          triggerMessageId: "message-auto-1",
          threadId: codexThread,
          agentId: "codex",
        });
        expect(await store.findThreadChannelId({ workspaceId: "ws", threadId: codexThread })).toBe(
          channelId,
        );
        expect(conversation).not.toBe(codexThread);
        expect((await store.startChannelThread({ ...person, body: "Again" })).thread.id).toBe(
          conversation,
        );
      } finally {
        try {
          await sessions?.closeAll();
        } finally {
          await lifecycle.stop();
          await rm(root, { recursive: true, force: true });
        }
      }
    },
    REAL_DAEMON_TEST_TIMEOUT_MS,
  );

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
