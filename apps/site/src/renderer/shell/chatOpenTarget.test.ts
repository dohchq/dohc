import { describe, expect, it } from "vitest";
import { chatMentionOpenTarget, graphChatOpenTarget } from "./chatOpenTarget";

describe("targeted chat navigation", () => {
  it("opens agent chat mentions and graph nodes in the chat lane, never Post view", () => {
    const mentionTarget = chatMentionOpenTarget({
      attachment: {
        attachmentId: "attachment-agent",
        messageId: "message-agent",
        threadId: "thread-agent",
        targetKind: "file",
        objectId: "object-1",
        pathHint: "budget.md",
        createdAtMs: 0,
      },
      message: {
        id: "message-agent",
        authorDisplayName: "Finance guy",
        preview: "Updated budget",
        createdAtMs: 0,
      },
      thread: {
        id: "thread-agent",
        title: "First message",
        createdAtMs: 0,
        updatedAtMs: 0,
      },
      channelId: "agent-channel",
      channelName: "finance-guy",
      channelKind: "agent",
    });
    expect(mentionTarget).toMatchObject({
      surface: "channel",
      nav: {
        level: "channel",
        lane: "chat",
        focusMessageId: "message-agent",
        channel: { id: "agent-channel", kind: "agent" },
      },
    });

    const graphTarget = graphChatOpenTarget({
      path: "chat-thread:thread-agent",
      kind: "chat-thread",
      threadId: "thread-agent",
      channelId: "agent-channel",
      channelName: "finance-guy",
      channelSlug: "finance-guy",
      channelKind: "agent",
      title: "First message",
      incoming: 1,
      outgoing: 0,
    });
    expect(graphTarget).toMatchObject({
      surface: "channel",
      nav: {
        level: "channel",
        lane: "chat",
        channel: { id: "agent-channel", kind: "agent" },
      },
    });
    if (graphTarget.surface === "channel") {
      expect(graphTarget.nav.focusMessageId).toBeUndefined();
    }
  });
});
