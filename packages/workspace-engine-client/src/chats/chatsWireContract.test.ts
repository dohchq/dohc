import { ProtocolShapeError } from "../wireSchema";
import { describe, expect, it } from "vitest";
import { CHATS_METHOD, decodeChatsResult } from "./chatsWireContract";

describe("link messages", () => {
  const linkAuthor = {
    kind: "link",
    displayName: "Guest",
    grantId: "grant-1",
    principalId: "principal-1",
  };
  const linkMessage = {
    id: "m",
    workspaceId: "w",
    threadId: "t",
    author: linkAuthor,
    body: "Hello from the link",
    createdAtMs: 1,
    attachments: [],
  };

  it("decodes an agent's link message with its connection, and only on a link author", () => {
    const agent = { ...linkAuthor, displayName: "Helper", agentConnectionId: "connection-1" };
    expect(
      decodeChatsResult(CHATS_METHOD.messageSend, { ...linkMessage, author: agent }).author,
    ).toEqual(agent);
    for (const author of [
      { ...agent, agentConnectionId: "" },
      { kind: "human", displayName: "Ada", agentConnectionId: "connection-1" },
      { kind: "agent", displayName: "Helper", agentConnectionId: "connection-1" },
    ]) {
      expect(
        () => decodeChatsResult(CHATS_METHOD.messageSend, { ...linkMessage, author }),
        JSON.stringify(author),
      ).toThrow(ProtocolShapeError);
    }
  });

  it("rejects a link message that names an account or lacks its link", () => {
    for (const extra of [
      { authorUserId: "user-ada" },
      { authorOwnerDisplayName: "Ada" },
      { authorActorKey: '{"kind":"unknown"}' },
      { origin: "cli" },
      { automation: { automationId: "collection:tasks#stamp" } },
    ]) {
      expect(
        () => decodeChatsResult(CHATS_METHOD.messageSend, { ...linkMessage, ...extra }),
        JSON.stringify(extra),
      ).toThrow(ProtocolShapeError);
    }
    for (const author of [
      { kind: "link", displayName: "Guest", grantId: "grant-1" },
      { kind: "link", displayName: "Guest", principalId: "principal-1" },
      { ...linkAuthor, grantId: "" },
      { ...linkAuthor, kind: "human" },
    ]) {
      expect(
        () => decodeChatsResult(CHATS_METHOD.messageSend, { ...linkMessage, author }),
        JSON.stringify(author),
      ).toThrow(ProtocolShapeError);
    }
    expect(() =>
      decodeChatsResult(CHATS_METHOD.threadsListForChannel, {
        threads: [
          {
            thread: {
              id: "t",
              workspaceId: "w",
              title: "Hello",
              createdAtMs: 1,
              updatedAtMs: 1,
              channelId: "c",
            },
            messageCount: 1,
            lastReadSequence: 0,
            unreadCount: 1,
            openDecisionCount: 0,
            openingMessage: {
              id: "m",
              author: linkAuthor,
              authorUserId: "user-ada",
              createdAtMs: 1,
              bodySnippet: "Hello",
              reactions: [],
            },
          },
        ],
        nextCursor: null,
      }),
    ).toThrow(ProtocolShapeError);
  });
});
