import { describe, expect, it } from "vitest";
import type { ChatWrite } from "../server/chatWrites";
import type { OutboxState } from "../server/outbox";
import type { ChatReaction } from "../server/workspaceReads";
import type { OutboxRecord } from "./conversationWrites";
import {
  confirmedReactions,
  nextReaction,
  reactionRecords,
  withLocalReactions,
  withReactions,
} from "./reactions";
import type { Message } from "./types";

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

  it("never take an agent's reaction with the account's ID as the account's", () => {
    expect(confirmedReactions([by("👀", "u-1", "agent")], "u-1")).toEqual([
      { emoji: "👀", count: 1, authors: ["u-1"] },
    ]);
  });

  it("name each distinct reactor once in order, keeping people who share a name and leaving out blank names", () => {
    const named = (emoji: string, authorId: string, authorName: string): ChatReaction => ({
      ...by(emoji, authorId),
      authorName,
    });
    expect(
      confirmedReactions(
        [
          named("👍", "u-2", "Maya"),
          named("👍", "a-1", "Scout"),
          named("👍", "u-2", "Maya"),
          named("👍", "u-3", "Maya"),
          named("👍", "u-4", "  "),
          named("🎉", "u-5", ""),
        ],
        "u-1",
      ),
    ).toEqual([
      { emoji: "👍", count: 5, authors: ["Maya", "Scout", "Maya"] },
      { emoji: "🎉", count: 1 },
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

  it("keep who reacted while this phone's own reaction changes the count", () => {
    const named = [{ emoji: "👍", count: 2, mine: true, authors: ["Maya", "Ice"] }];
    expect(
      withLocalReactions(named, [reacted("👍", "removed", { stage: "sending" })], "m-1").reactions,
    ).toEqual([{ emoji: "👍", count: 1, pending: true, authors: ["Maya", "Ice"] }]);
    expect(withLocalReactions(named, [], "m-1").reactions).toEqual(named);
  });

  it("follow the order they were made, so a later reaction wins", () => {
    const shown = withLocalReactions(
      [],
      [reacted("🚀", "added", saved), reacted("🚀", "removed", saved)],
      "m-1",
    );
    expect(shown.reactions).toEqual([]);
    expect(shown.waiting).toEqual({});
  });

  it("add an emoji the server has none of", () => {
    expect(withLocalReactions(confirmed, [reacted("✅", "added")], "m-1").reactions).toEqual([
      ...confirmed,
      { emoji: "✅", count: 1, mine: true, pending: true },
    ]);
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

  it("keep an earlier saved reaction when a later one is refused", () => {
    const shown = withLocalReactions(
      [],
      [reacted("✅", "added", saved), reacted("✅", "removed", refused)],
      "m-1",
    );
    expect(shown.reactions).toEqual([{ emoji: "✅", count: 1, mine: true }]);
  });

  it("show a withheld one pending, with its Send, and hold its emoji", () => {
    const withheld = reacted("🎉", "added", { withheld: true });
    const shown = withLocalReactions(confirmed, [withheld], "m-1");
    expect(shown.reactions[1]).toEqual({ emoji: "🎉", count: 2, mine: true, pending: true });
    expect(shown.marks.map(({ mark }) => mark.state.kind)).toEqual(["withheld"]);
    expect(shown.waiting).toEqual({ "🎉": null });
  });

  it("let a tap cancel only a queued one no request has carried that the server's state undoes, emoji by emoji", () => {
    const mine = [{ emoji: "👍", count: 1, mine: true }];
    const removal = reacted("👍", "removed");
    const added = reacted("🎉", "added");
    expect(withLocalReactions(mine, [removal, added], "m-1").waiting).toEqual({
      "👍": removal.operationId,
      "🎉": added.operationId,
    });
    for (const record of [
      reacted("👍", "added"),
      reacted("👍", "removed", { attempted: true }),
      reacted("👍", "removed", { withheld: true }),
      reacted("👍", "removed", { stage: "sending", attempted: true }),
    ])
      expect(withLocalReactions(mine, [record], "m-1").waiting).toEqual({ "👍": null });
  });

  it("keep the chip of the account's sole reaction, at none and pending, while its removal isn't settled", () => {
    const sole = [{ emoji: "👍", count: 1, mine: true }];
    for (const fields of [
      {},
      { withheld: true },
      { stage: "sending" as const, attempted: true },
      { stage: "stalled" as const, attempted: true },
    ]) {
      const removal = reacted("👍", "removed", fields);
      const shown = withLocalReactions(sole, [removal], "m-1");
      expect(shown.reactions).toEqual([{ emoji: "👍", count: 0, pending: true }]);
      expect(shown.waiting).toEqual({
        "👍": Object.keys(fields).length ? null : removal.operationId,
      });
    }
    // Saved, it goes, as the server will show it.
    expect(withLocalReactions(sole, [reacted("👍", "removed", saved)], "m-1").reactions).toEqual(
      [],
    );
  });

  it("list one still sending, so it can be discarded from its message", () => {
    const stalled = reacted("👍", "removed", { stage: "stalled", attempted: true });
    const shown = withLocalReactions([{ emoji: "👍", count: 1, mine: true }], [stalled], "m-1");
    expect(shown.marks).toEqual([
      {
        emoji: "👍",
        state: "removed",
        mark: expect.objectContaining({
          operationId: stalled.operationId,
          state: { kind: "stalled" },
        }),
      },
    ]);
  });

  it("keep a saved one a read since shows otherwise pending, and list it to discard", () => {
    // The read shows 👍 without the account's, and 🎉 with it: another device changed both.
    const read = [
      { emoji: "👍", count: 1 },
      { emoji: "🎉", count: 2, mine: true },
    ];
    const added = reacted("👍", "added", saved);
    const removed = reacted("🎉", "removed", saved);
    const shown = withLocalReactions(read, [added, removed], "m-1", [
      added.operationId,
      removed.operationId,
    ]);
    expect(shown.reactions).toEqual([
      { emoji: "👍", count: 2, mine: true, pending: true },
      { emoji: "🎉", count: 1, pending: true },
    ]);
    expect(shown.marks).toEqual([
      {
        emoji: "👍",
        state: "added",
        mark: expect.objectContaining({
          operationId: added.operationId,
          state: { kind: "saved" },
        }),
      },
      {
        emoji: "🎉",
        state: "removed",
        mark: expect.objectContaining({
          operationId: removed.operationId,
          state: { kind: "saved" },
        }),
      },
    ]);
    // Saved, before a read since shows otherwise, it shows as settled, with nothing to do.
    const settled = withLocalReactions(read, [added], "m-1");
    expect(settled.reactions[0]).toEqual({ emoji: "👍", count: 2, mine: true });
    expect(settled.marks).toEqual([]);
  });

  it("match an emoji typed in another Unicode form", () => {
    const shown = withLocalReactions(
      [{ emoji: "é", count: 1, mine: true }],
      [reacted("é", "removed", saved)],
      "m-1",
    );
    expect(shown.reactions).toEqual([]);
  });

  it("ignore another message's reactions", () => {
    const shown = withLocalReactions(confirmed, [reacted("🎉", "added", {}, "m-2")], "m-1");
    expect(shown).toEqual({ reactions: confirmed, marks: [], waiting: {} });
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

  it("follows what shows, a pending reaction included", () => {
    const message: Message = {
      id: "m-1",
      threadId: "thread-1",
      author: { id: "a", name: "A", kind: "person" },
      at: "",
      minute: 0,
      body: [],
    };
    const shown = withReactions(message, [], [reacted("👍", "added", { stage: "sending" })]);
    expect(shown.reactionsWaiting).toEqual({ "👍": null });
    expect(nextReaction(shown.reactions, "👍")).toBe("removed");
  });
});
