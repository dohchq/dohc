import { describe, expect, it } from "vitest";
import type { ChatWrite } from "../server/chatWrites";
import type { OutboxState } from "../server/outbox";
import type { OutboxRecord } from "./conversationWrites";
import {
  fileCommentRows,
  heldPause,
  localOffers,
  maySend,
  recoveryRows,
  streamRows,
  threadRows,
  unsentChats,
} from "./outboxMessages";

const ME = { origin: "https://dohc.example.com", accountId: "u-1" };
const HERE = { ...ME, workspaceId: "ws-1" };

let sequence = 0;
function record(write: ChatWrite, fields: Partial<OutboxRecord> = {}): OutboxRecord {
  sequence += 1;
  return {
    ...HERE,
    operationId: `op-${sequence}`,
    messageId: `message-${sequence}`,
    sequence,
    dependsOn: null,
    target: { kind: "stream", id: "group-1" },
    write,
    stage: "queued",
    attempted: false,
    withheld: false,
    pendingSinceMs: null,
    result: null,
    ...fields,
  };
}
const send = (body: string, streamId = "group-1"): ChatWrite => ({
  operation: "send",
  args: { streamId, body },
});
const reply = (body: string, threadId: string | null): ChatWrite => ({
  operation: "reply",
  args: { threadId, body },
});
const state = (
  records: OutboxRecord[],
  unreadable: string[] = [],
  unconfirmed: string[] = [],
): OutboxState => ({
  status: "ready",
  records,
  unreadable,
  deletion: "none",
  unconfirmed,
});

describe("a stream's outbox rows", () => {
  it("show only this account's writes to this workspace's stream", () => {
    const mine = record(send("Mine"));
    const rows = streamRows(
      state([
        mine,
        record(send("Other account"), { accountId: "u-2" }),
        record(send("Other server"), { origin: "https://other.example.com" }),
        record(send("Other workspace"), { workspaceId: "ws-2" }),
        record(send("Other chat", "group-2")),
        record({ operation: "react", args: { messageId: "m", emoji: "👍", state: "added" } }),
      ]),
      HERE,
      "group-1",
      new Set(),
    );
    expect(rows.map((row) => row.mark.body)).toEqual(["Mine"]);
    expect(rows[0]).toMatchObject({ messageId: mine.messageId, lane: "chat" });
  });

  it("leave a message to the server's row once a read shows it, before the outbox hands it off", () => {
    const saved = record(send("Saved"), {
      stage: "saved",
      attempted: true,
      result: { kind: "saved", threadId: "t", messageId: "message-from-server" },
    });
    const pending = record(send("Pending"), { stage: "sending", attempted: true });
    expect(
      streamRows(state([saved, pending]), HERE, "group-1", new Set(["message-from-server"])).map(
        (row) => row.mark.body,
      ),
    ).toEqual(["Pending"]);
    // Saved, and no read shows it yet: it stays, so it never disappears and comes back.
    expect(
      streamRows(state([saved]), HERE, "group-1", new Set()).map((row) => row.mark.state),
    ).toEqual([{ kind: "saved" }]);
  });

  it("give a held message Copy and Discard, warn that anything unsettled may already have been sent, and say why once", () => {
    const held = record(send("Held"), { stage: "sending", attempted: true, held: "busy" });
    const outbox = state([record(send("Elsewhere"), { workspaceId: "ws-2" }), held]);
    const [row] = streamRows(outbox, HERE, "group-1", new Set());
    expect(localOffers(row!.mark, { sendable: true, discardsPending: false })).toEqual({
      send: false,
      copy: true,
      discard: true,
    });
    const mark = (state: OutboxRecord["stage"], fields: Partial<OutboxRecord> = {}) =>
      streamRows(
        outboxOf(record(send("x"), { stage: state, ...fields })),
        HERE,
        "group-1",
        new Set(),
      )[0]!.mark;
    const outboxOf = (one: OutboxRecord) => state([one]);
    expect(maySend(row!.mark)).toBe(true);
    // Not yet asked, it may still start before the Discard does.
    expect(maySend(mark("queued"))).toBe(true);
    expect(maySend(mark("queued", { withheld: true }))).toBe(false);
    expect(maySend(mark("sending", { withheld: true, attempted: true }))).toBe(true);
    expect(heldPause(outbox, HERE)).toBe("busy");
    expect(heldPause(outbox, HERE, ["group-1"])).toBe("busy");
    expect(heldPause(outbox, HERE, ["group-2", "thread-x"])).toBeNull();
    const reaction = record(
      { operation: "react", args: { messageId: "m", emoji: "👍", state: "added" } },
      {
        target: { kind: "thread", id: "thread-x" },
        stage: "sending",
        attempted: true,
        held: "offline",
      },
    );
    expect(heldPause(state([reaction]), HERE, ["group-2", "thread-x"])).toBe("offline");
    expect(heldPause(outbox, { ...HERE, workspaceId: "ws-3" })).toBeNull();
  });
});

describe("Messages on this phone", () => {
  it("list the account's unsaved messages in every workspace, and records that can't be read", () => {
    const here = record(send("Here"), { withheld: true });
    const there = record(send("There"), { workspaceId: "ws-2", stage: "stalled", attempted: true });
    const { rows, unreadable } = recoveryRows(
      state(
        [
          here,
          there,
          record(send("Saved"), {
            stage: "saved",
            result: { kind: "saved", threadId: null, messageId: null },
          }),
          record(send("Not mine"), { accountId: "u-2" }),
        ],
        ["handle-1"],
      ),
      ME,
    );
    expect(rows).toEqual([
      {
        workspaceId: "ws-1",
        streamId: "group-1",
        threadId: null,
        mark: expect.objectContaining({ body: "Here" }),
      },
      {
        workspaceId: "ws-2",
        streamId: "group-1",
        threadId: null,
        mark: expect.objectContaining({ body: "There" }),
      },
    ]);
    expect(unreadable).toEqual(["handle-1"]);
  });
});

describe("replies on this phone", () => {
  it("show in a thread only this account's, in this workspace, until a read shows them", () => {
    const mine = record(reply("Mine", "thread-1"));
    const shown = record(reply("Shown", "thread-1"));
    const rows = threadRows(
      state([
        mine,
        shown,
        record(reply("Other thread", "thread-2")),
        record(reply("Other account", "thread-1"), { accountId: "u-2" }),
        record(reply("Other workspace", "thread-1"), { workspaceId: "ws-2" }),
        record(send("A message", "thread-1")),
      ]),
      HERE,
      "thread-1",
      new Set([shown.messageId ?? ""]),
    );
    expect(rows.map((row) => row.mark.body)).toEqual(["Mine"]);
  });

  it("shows pending file comments until fileChats includes their saved threadId, and exposes filePath in recoveryRows", () => {
    const comment = (path: string, expectedObjectId: string, body: string) => ({
      operation: "comment" as const,
      args: { path, expectedObjectId, body },
    });
    const pending = record(comment("docs/plan.md", "obj-1", "Waiting comment"), {
      target: { kind: "file", id: "obj-1" },
    });
    const savedShown = record(comment("docs/plan.md", "obj-1", "Already listed"), {
      target: { kind: "file", id: "obj-1" },
      stage: "saved",
      attempted: true,
      result: { kind: "saved", threadId: "thread-listed", messageId: "msg-listed" },
    });
    const otherFile = record(comment("docs/other.md", "obj-2", "Other file"), {
      target: { kind: "file", id: "obj-2" },
    });
    const all = state([pending, savedShown, otherFile]);
    expect(
      fileCommentRows(all, HERE, "docs/plan.md", "obj-1", new Set(["thread-listed"])).map(
        (r) => r.mark.body,
      ),
    ).toEqual(["Waiting comment"]);
    // A replaced file at the same path with a new expectedObjectId never resurrects old comments.
    expect(fileCommentRows(all, HERE, "docs/plan.md", "obj-replaced", new Set())).toEqual([]);
    expect(recoveryRows(all, { origin: HERE.origin, accountId: HERE.accountId }).rows).toEqual([
      expect.objectContaining({
        workspaceId: "ws-1",
        streamId: null,
        threadId: null,
        filePath: "docs/plan.md",
      }),
      expect.objectContaining({
        workspaceId: "ws-1",
        streamId: null,
        threadId: null,
        filePath: "docs/other.md",
      }),
    ]);
  });
});

describe("Chats' marks", () => {
  const refused = {
    stage: "refused" as const,
    attempted: true,
    result: {
      kind: "refused" as const,
      reason: "too old" as const,
      threadId: null,
      winnerMessageId: null,
    },
  };
  const groups = [
    { id: "group-1", threadIds: ["thread-1"] },
    { id: "joined", channelWireId: "wire-2", threadIds: ["thread-2"] },
    { id: "quiet", threadIds: ["thread-3"] },
  ];

  it("mark each chat holding a message, post or reply that needs the person, by its row's ID", () => {
    const post = record(
      { operation: "post", args: { groupId: "wire-2", body: "p" } },
      { withheld: true },
    );
    const chats = unsentChats(
      state([
        record(send("refused"), refused),
        post,
        record(reply("waits", null), {
          dependsOn: post.operationId,
          stage: "refused",
          attempted: false,
          result: refused.result,
        }),
        record(reply("in a thread", "thread-3"), {
          result: { kind: "missing", reason: "gone" },
          stage: "refused",
        }),
      ]),
      HERE,
      groups,
    );
    expect([...chats].sort()).toEqual(["group-1", "joined", "quiet"]);
  });
});
