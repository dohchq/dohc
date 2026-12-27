import { describe, expect, it, vi } from "vitest";
import { ChatsLiveAdapter } from "@dohc/workspace-engine-client";
import type { EngineWorkspaceSessions } from "@dohc/workspace-engine-client/daemon";
import { createLiveLinkedChatStore } from "./liveLinkedChatStore";
import { requireEngineBinaryOrSkip } from "../testing/engineBinary";
import {
  createRealDaemonLifecycle,
  createRealDaemonWorkspaceSessions,
  REAL_DAEMON_TEST_TIMEOUT_MS,
} from "../testing/realDaemonWorkspaceSessions";
import { createTestScratch } from "./testTemp";

const engine = requireEngineBinaryOrSkip();

describe("live linked chat store real daemon", () => {
  it.skipIf(engine.missing)(
    "real_daemon_chat_flow_round_trips_channel_thread_message_and_read_state",
    async () => {
      const rootPath = await createTestScratch("dohc-live-chat-e2e-");
      const workspace = {
        workspaceId: `workspace-live-chat-e2e-${process.pid}`,
        rootPath,
      };
      const lifecycle = createRealDaemonLifecycle({
        command: engine.require(),
      });
      let sessions: EngineWorkspaceSessions | null = null;
      try {
        await lifecycle.start();
        sessions = createRealDaemonWorkspaceSessions(lifecycle);
        const store = createLiveLinkedChatStore(workspace, sessions, {
          accountReadOwner: () => "person",
        });
        const seed = vi
          .spyOn(ChatsLiveAdapter.prototype, "seedAccountReads")
          .mockRejectedValueOnce(new Error("interrupted"));
        const report = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          for (let i = 0; i < 3; i++)
            await store.listChannels({ workspaceId: workspace.workspaceId });
          expect.soft(seed).toHaveBeenCalledTimes(2);
          expect(report).toHaveBeenCalledOnce();
        } finally {
          seed.mockRestore();
          report.mockRestore();
        }
        const channel = await store.createChannel({
          workspaceId: workspace.workspaceId,
          name: "Real daemon",
          kind: "channel",
        });
        const started = await store.startChannelThread({
          authorActorKey: null,
          workspaceId: workspace.workspaceId,
          channelId: channel.id,
          author: { kind: "human", displayName: "Sam" },
          body: "First message",
        });
        const reply = await store.sendMessage({
          authorActorKey: null,
          workspaceId: workspace.workspaceId,
          threadId: started.thread.id,
          author: { kind: "agent", displayName: "Codex" },
          body: "Second message",
        });

        const reaction = {
          workspaceId: workspace.workspaceId,
          threadId: started.thread.id,
          messageId: reply.id,
          emoji: "👍",
          state: "added",
          author: { kind: "agent", authorId: "sam", displayName: "Helper", agentId: "helper" },
        } as const;
        await expect(store.setReaction(reaction)).resolves.toMatchObject({
          author: reaction.author,
        });
        await store.setReaction({
          ...reaction,
          author: { ...reaction.author, agentId: "researcher", displayName: "Researcher" },
        });
        await store.setReaction({ ...reaction, state: "removed" });
        await expect(
          store.listReactions({ workspaceId: workspace.workspaceId, threadId: started.thread.id }),
        ).resolves.toMatchObject([{ author: { agentId: "researcher" } }]);

        await expect(store.listChannels({ workspaceId: workspace.workspaceId })).resolves.toEqual([
          expect.objectContaining({ id: channel.id, name: "Real daemon" }),
        ]);
        await expect(
          store.listChannelThreads({
            workspaceId: workspace.workspaceId,
            channelId: channel.id,
          }),
        ).resolves.toEqual([
          expect.objectContaining({
            thread: expect.objectContaining({ id: started.thread.id }),
            messageCount: 2,
          }),
        ]);
        await expect(
          store.listMessages({
            workspaceId: workspace.workspaceId,
            threadId: started.thread.id,
          }),
        ).resolves.toEqual([
          expect.objectContaining({ id: started.message.id }),
          expect.objectContaining({ id: reply.id }),
        ]);
        await expect(
          store.markThreadRead({
            workspaceId: workspace.workspaceId,
            threadId: started.thread.id,
            upToSequence: 2,
          }),
        ).resolves.toMatchObject({
          lastReadSequence: 2,
          revision: 2,
        });
      } finally {
        await sessions?.closeAll();
        await lifecycle.stop();
      }
    },
    REAL_DAEMON_TEST_TIMEOUT_MS,
  );
});
