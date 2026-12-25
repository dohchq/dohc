import { describe, expect, it } from "vitest";
import type { ChatWrite } from "../server/chatWrites";
import type { OutboxState } from "../server/outbox";
import type { ChatReaction } from "../server/workspaceReads";
import type { OutboxRecord } from "./conversationWrites";
import { confirmedReactions, nextReaction, reactionRecords, withLocalReactions } from "./reactions";

const HERE = { origin: "https://dohc.example.com", accountId: "u-1", workspaceId: "ws-1" };

let sequence = 0;
function reacted(
  emoji: string,
  state: "added" | "removed",
  fields: Partial<OutboxRecord> = {},
  messageId = "m-1",
): OutboxRecord {
  sequence += 1;
  const write: ChatWrite = { operation: "react", args: { messageId, emoji, state } };
  return {
    ...HERE,
    operationId: `op-${sequence}`,
    messageId: null,
    sequence,
    dependsOn: null,
    target: { kind: "thread", id: "thread-1" },
    write,
    stage: "queued",
    attempted: false,
    withheld: false,
    pendingSinceMs: null,
    result: null,
    ...fields,
  };
}
const saved = {
  stage: "saved" as const,
  attempted: true,
  result: { kind: "saved" as const, threadId: null, messageId: null },
};
const refused = {
  stage: "refused" as const,
  attempted: true,
  result: {
    kind: "refused" as const,
    reason: "Couldn't send" as const,
    threadId: null,
    winnerMessageId: null,
  },
};

const by = (
  emoji: string,
  authorId: string,
  authorKind: "human" | "agent" = "human",
): ChatReaction => ({ emoji, authorId, authorKind, authorName: authorId, atMs: 0 });

describe("the server's reactions", () => {
  it("count each emoji once, in NFC and trimmed as the relay keeps it, and mark the account's own", () => {
    // "é" composed and decomposed are one emoji key after NFC.
    const decomposed = "é";
    expect(
      confirmedReactions(
        [by("👍", "u-2"), by(" 👍 ", "u-1"), by("é", "u-3"), by(decomposed, "u-4")],
        "u-1",
      ),
    ).toEqual([
      { emoji: "👍", count: 2, mine: true, authors: ["u-2", "u-1"] },
      { emoji: "é", count: 2, authors: ["u-3", "u-4"] },
    ]);
  });
});

describe("this phone's reactions over the server's", () => {
  const confirmed = [
    { emoji: "👍", count: 2, mine: true },
    { emoji: "🎉", count: 1 },
  ];

  it("show the latest one for each emoji, pending until saved, keeping everyone else's count", () => {
    const shown = withLocalReactions(
      confirmed,
      [
        reacted("👍", "removed", saved),
        reacted("🎉", "added", { stage: "sending", attempted: true }),
      ],
      "m-1",
    );
    expect(shown.reactions).toEqual([
      { emoji: "👍", count: 1 },
      { emoji: "🎉", count: 2, mine: true, pending: true },
    ]);
    expect(shown.waiting).toEqual({ "🎉": null });
    expect(shown.marks).toEqual([]);
  });

  it("show the server's state again when one is refused, and keep it to discard", () => {
    const failed = reacted("🎉", "added", refused);
    const shown = withLocalReactions(confirmed, [failed], "m-1");
    expect(shown.reactions).toEqual(confirmed);
    expect(shown.marks).toEqual([
      {
        emoji: "🎉",
        state: "added",
        mark: expect.objectContaining({ operationId: failed.operationId }),
      },
    ]);
    expect(shown.waiting).toEqual({});
  });
});

describe("the outbox's reactions", () => {
  it("are only this account's, in this workspace, by message", () => {
    const mine = reacted("👍", "added");
    const other = reacted("👍", "added", {}, "m-2");
    const state: OutboxState = {
      status: "ready",
      records: [
        mine,
        other,
        reacted("👍", "added", { accountId: "u-2" }),
        reacted("👍", "added", { origin: "https://other.example.com" }),
        reacted("👍", "added", { workspaceId: "ws-2" }),
      ],
      unreadable: [],
      deletion: "none",
      unconfirmed: [],
    };
    const byMessage = reactionRecords(state, HERE);
    expect(byMessage.get("m-1")).toEqual([mine]);
    expect(byMessage.get("m-2")).toEqual([other]);
  });
});

describe("a tap on a reaction", () => {
  it("asks to remove the account's own, and to add any other, never a toggle", () => {
    const reactions = [
      { emoji: "👍", count: 2, mine: true },
      { emoji: "🎉", count: 1 },
    ];
    expect(nextReaction(reactions, "👍")).toBe("removed");
    expect(nextReaction(reactions, "🎉")).toBe("added");
    expect(nextReaction(undefined, "🚀")).toBe("added");
  });
});
