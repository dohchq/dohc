import { describe, expect, it } from "vitest";
import type { ChatsNav } from "../workbench/ChatsView";
import { canonicalChatsNav, chatsNavigationLeavesConversation } from "./chatsNav";

describe("targeted chat navigation", () => {
  const threadNav = (threadId: string, focusMessageId?: string): ChatsNav => ({
    level: "thread",
    channel: {
      id: "channel-1",
      name: "general",
      slug: "general",
      kind: "channel",
      createdAtMs: 0,
      updatedAtMs: 0,
      threadCount: 1,
      unreadCount: 0,
    },
    thread: {
      id: threadId,
      channelId: "channel-1",
      title: "Discussion",
      createdAtMs: 0,
      updatedAtMs: 0,
      messageCount: 2,
      lastReadSequence: 0,
      unreadCount: 0,
    },
    ...(focusMessageId ? { focusMessageId } : {}),
  });

  it("keeps drafts for a message jump but clears them for another conversation", () => {
    const focused = threadNav("thread-1", "message-1");
    expect(chatsNavigationLeavesConversation(focused, threadNav("thread-1", "message-2"))).toBe(
      false,
    );
    expect(chatsNavigationLeavesConversation(focused, threadNav("thread-2"))).toBe(true);
    expect(chatsNavigationLeavesConversation(focused, focused)).toBe(false);
  });

  it("redirects agent thread navigation into Chat while keeping Group posts in Post view", () => {
    const base = threadNav("thread-1");
    if (base.level !== "thread") throw new Error("thread nav");
    const agentChannel = { ...base.channel, kind: "agent" as const, agentId: "nova" };
    const postWithOpening = {
      ...base.thread,
      openingMessage: {
        id: "open-1",
        presentation: { group: "ada", hue: null, self: false },
        authorKind: "human" as const,
        authorDisplayName: "Ada",
        createdAtMs: 0,
        bodySnippet: "Hi",
        reactions: [],
      },
    };
    expect(
      canonicalChatsNav({
        level: "thread",
        channel: agentChannel,
        thread: postWithOpening,
        focusMessageId: "reply-2",
      }),
    ).toEqual({
      level: "channel",
      channel: agentChannel,
      lane: "chat",
      focusMessageId: "reply-2",
    });
    expect(
      canonicalChatsNav({ level: "thread", channel: agentChannel, thread: postWithOpening }),
    ).toEqual({
      level: "channel",
      channel: agentChannel,
      lane: "chat",
      focusMessageId: "open-1",
    });
    const chatOnlyGroup: ChatsNav = {
      ...base,
      channel: { ...base.channel, type: "chat" },
    };
    expect(canonicalChatsNav(chatOnlyGroup)).toBe(chatOnlyGroup);
  });
});
