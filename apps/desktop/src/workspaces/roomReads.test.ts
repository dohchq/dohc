import type { ChatMessage, LinkedChatStore } from "@dohc/workspace-contracts/engine";
import { describe, expect, it } from "vitest";
import { roomRunStore } from "./roomReads";

const W = "home";
const room = { wireId: "wire-shop", folder: "canvas-shop" };
const message = (id: string, threadId: string, authorUserId?: string) =>
  ({
    id,
    threadId,
    body: `body ${id}`,
    author: { kind: "human", displayName: authorUserId ?? "local" },
    ...(authorUserId ? { authorUserId } : {}),
  }) as unknown as ChatMessage;
const messages: Record<string, ChatMessage[]> = {
  shop: [message("m1", "shop", "friend"), message("m2", "shop", "owner")],
  other: [message("m3", "other", "friend")],
};
const thread = (id: string) => ({ id, title: `first of ${id}` });

const store = {
  listChannels: async () => [
    { id: "c-shop", name: "Shop", wireId: "wire-shop" },
    { id: "c-other", name: "Other", wireId: "wire-other" },
  ],
  getChannelWireId: async () => null,
  findThreadChannelId: async ({ threadId }: { threadId: string }) =>
    threadId === "shop" ? "c-shop" : "c-other",
  getMessage: async ({ messageId }: { messageId: string }) =>
    Object.values(messages)
      .flat()
      .find((m) => m.id === messageId)!,
  listMessages: async ({ threadId }: { threadId: string }) => messages[threadId]!,
  listMessagesPage: async ({ threadId }: { threadId: string }) => ({
    messages: messages[threadId]!,
    nextAfterMessageOrder: 7,
  }),
  getThread: async ({ threadId }: { threadId: string }) => ({
    thread: thread(threadId),
    messageCount: messages[threadId]!.length,
  }),
  listThreads: async () => [thread("shop"), thread("other")],
  listChannelThreads: async ({ channelId }: { channelId: string }) => {
    const id = channelId === "c-shop" ? "shop" : "other";
    return [{ thread: thread(id), messageCount: 2, openingMessage: messages[id]![0] }];
  },
  listGroupStream: async ({ channelId }: { channelId: string }) => ({
    items: messages[channelId === "c-shop" ? "shop" : "other"]!.map((m) => ({
      message: m,
      reactions: [],
      post: {
        replyCount: 1,
        repliers: [{ author: m.author, authorUserId: "friend", lastReplyAtMs: 1 }],
        openDecisionCount: 0,
        latestAgentReply: { id: "r", author: m.author, authorUserId: "friend", bodyExcerpt: "x" },
      },
    })),
    nextBefore: null,
    readPosition: null,
  }),
  getThreadProjection: async ({ threadId }: { threadId: string }) => ({
    path: "p.md",
    readOnly: true,
    threadId,
    text: messages[threadId]!.map((m) => m.body).join("\n"),
  }),
  close: async () => undefined,
} as unknown as LinkedChatStore;
const owner = (m: Pick<ChatMessage, "authorUserId">) => m.authorUserId === "owner";

describe("a Room run's chat reads", () => {
  const reads = roomRunStore(store, room, owner);
  const at = (threadId: string) => ({ workspaceId: W, threadId });

  it("reads only the owner's messages in its Room, and every message elsewhere", async () => {
    expect((await reads.listMessages(at("shop"))).map((m) => m.id)).toEqual(["m2"]);
    expect((await reads.listMessagesPage({ ...at("shop"), limit: 10 })).messages).toHaveLength(1);
    expect((await reads.listMessages(at("other"))).map((m) => m.id)).toEqual(["m3"]);
    await expect(reads.getMessage({ workspaceId: W, messageId: "m1" })).rejects.toThrow(
      "not found",
    );
    await expect(reads.getMessage({ workspaceId: W, messageId: "m3" })).resolves.toMatchObject({
      id: "m3",
    });
    const projection = await reads.getThreadProjection(at("shop"));
    expect(projection.text).toContain("body m2");
    expect(projection.text).not.toContain("body m1");
  });

  it("names the Room's threads after the Room and counts only what it reads", async () => {
    expect(await reads.getThread(at("shop"))).toMatchObject({
      thread: { title: "Shop" },
      messageCount: 1,
    });
    expect((await reads.getThread(at("other"))).thread.title).toBe("first of other");
    expect((await reads.listThreads({ workspaceId: W })).map((t) => t.title)).toEqual([
      "Shop",
      "first of other",
    ]);
    const [summary] = await reads.listChannelThreads({ workspaceId: W, channelId: "c-shop" });
    expect(summary).toMatchObject({ thread: { title: "Shop" } });
    expect(summary).not.toHaveProperty("openingMessage");
  });

  it("leaves others' posts, repliers and replies out of the Room's stream", async () => {
    const stream = await reads.listGroupStream({ workspaceId: W, channelId: "c-shop" });
    expect(stream.items.map((item) => item.message.id)).toEqual(["m2"]);
    expect(stream.items[0]!.post).toMatchObject({ repliers: [] });
    expect(stream.items[0]!.post).not.toHaveProperty("latestAgentReply");
    const other = await reads.listGroupStream({ workspaceId: W, channelId: "c-other" });
    expect(other.items[0]!.post?.repliers).toHaveLength(1);
  });

  it("passes every other call to the store", async () => {
    await expect(reads.listChannels({ workspaceId: W })).resolves.toHaveLength(2);
  });
});
