import { describe, expect, it } from "vitest";
import type { ChatsNav } from "../workbench/ChatsView";
import {
  chatEditorTitle,
  chatsNavigationLeavesConversation,
  chatsNavigationRequiresRemount,
} from "./chatsNav";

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

  it("names a tab for the post it shows, and for its Group once the post closes", () => {
    const thread = threadNav("thread-1");
    if (thread.level !== "thread") throw new Error("thread nav");
    expect(chatEditorTitle(thread, [])).toBe("Discussion");
    expect(chatEditorTitle({ level: "channel", channel: thread.channel }, [])).toBe("general");
    const untitled: ChatsNav = {
      ...thread,
      thread: {
        ...thread.thread,
        title: "New chat",
        openingMessage: {
          id: "message-1",
          presentation: { group: "ada", hue: null, self: false },
          authorKind: "human",
          authorDisplayName: "Ada",
          createdAtMs: 0,
          bodySnippet: "",
          reactions: [],
          deletedAtMs: 5,
        },
      },
    };
    expect(chatEditorTitle(untitled, [])).toBe("Post in #general");
    const agentThread: ChatsNav = {
      ...thread,
      channel: { ...thread.channel, kind: "agent", agentId: "nova" },
    };
    expect(chatEditorTitle(agentThread, [{ id: "nova", name: "Nova", hue: "olive" }])).toBe("Nova");
  });

  it("remounts the live chat for a message backlink inside the current thread", () => {
    expect(
      chatsNavigationRequiresRemount(
        threadNav("thread-1", "message-1"),
        threadNav("thread-1", "message-2"),
      ),
    ).toBe(true);
    expect(
      chatsNavigationRequiresRemount(threadNav("thread-1", "message-1"), threadNav("thread-1")),
    ).toBe(false);
  });

  it("remounts an agent conversation for a jump to one of its messages", () => {
    const thread = threadNav("thread-1");
    if (thread.level !== "thread") throw new Error("thread nav");
    const lane = (focusMessageId?: string): ChatsNav => ({
      level: "channel",
      channel: thread.channel,
      ...(focusMessageId ? { focusMessageId } : {}),
    });
    expect(chatsNavigationRequiresRemount(lane(), lane("message-2"))).toBe(true);
    expect(chatsNavigationRequiresRemount(lane("message-2"), lane())).toBe(false);
    expect(chatsNavigationRequiresRemount(lane(), { ...lane(), lane: "chat" } as ChatsNav)).toBe(
      true,
    );
  });

  it("keeps drafts for a message jump but clears them for another conversation", () => {
    const focused = threadNav("thread-1", "message-1");
    expect(chatsNavigationLeavesConversation(focused, threadNav("thread-1", "message-2"))).toBe(
      false,
    );
    expect(chatsNavigationLeavesConversation(focused, threadNav("thread-2"))).toBe(true);
    expect(chatsNavigationLeavesConversation(focused, focused)).toBe(false);
  });
});
