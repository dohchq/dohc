import { describe, expect, it } from "vitest";
import type { ChatWrite } from "../server/chatWrites";
import type { OutboxState } from "../server/outbox";
import type { OutboxRecord } from "./conversationWrites";
import {
  fileCommentRows,
  heldPause,
  laneRows,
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
const post = (body: string, title?: string): ChatWrite => ({
  operation: "post",
  args: { groupId: "group-1", body, ...(title ? { title } : {}) },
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

  it("put a post in the posts lane, with its title", () => {
    const [row] = streamRows(state([record(post("Body", "Plan"))]), HERE, "group-1", new Set());
    expect(row).toMatchObject({ lane: "posts", title: "Plan", mark: { body: "Body" } });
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

  it("don't show a refused message twice when its message was published", () => {
    const refused = record(send("Partial"), {
      stage: "refused",
      attempted: true,
      result: { kind: "refused", reason: "Couldn't send", threadId: null, winnerMessageId: null },
    });
    expect(
      streamRows(state([refused]), HERE, "group-1", new Set([refused.messageId ?? ""])),
    ).toEqual([]);
  });

  it("say where each write stands", () => {
    const states = streamRows(
      state([
        record(send("a")),
        record(send("b"), { stage: "sending", attempted: true }),
        record(send("c"), { stage: "stalled", attempted: true }),
        record(send("d"), { withheld: true }),
        record(send("e"), {
          stage: "refused",
          attempted: true,
          result: { kind: "refused", reason: "too old", threadId: null, winnerMessageId: null },
        }),
        record(send("f"), {
          stage: "refused",
          attempted: true,
          result: { kind: "missing", reason: "gone" },
        }),
        record(send("g"), { stage: "sending", attempted: true, held: "offline" }),
        record(send("h"), { stage: "stalled", attempted: true, held: "not-found" }),
        record(send("i"), {
          stage: "saved",
          attempted: true,
          savedAtMs: 1_000,
          result: { kind: "saved", threadId: "t", messageId: null },
        }),
      ]),
      HERE,
      "group-1",
      new Set(),
    ).map((row) => row.mark.state);
    expect(states).toEqual([
      { kind: "waiting" },
      { kind: "sending" },
      { kind: "stalled" },
      { kind: "withheld" },
      { kind: "refused", reason: "too old" },
      { kind: "missing" },
      { kind: "held", reason: "offline" },
      { kind: "held", reason: "not-found" },
      { kind: "saved", atMs: 1_000 },
    ]);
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

  it("keep a withheld message's stored body and operation, for Send", () => {
    const withheld = record(send("Stored body"), { withheld: true });
    const [row] = streamRows(state([withheld]), HERE, "group-1", new Set());
    expect(row?.mark).toEqual({
      operationId: withheld.operationId,
      state: { kind: "withheld" },
      attempted: false,
      body: "Stored body",
    });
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

  it("name a reply's or reaction's thread once it's known, so it opens there", () => {
    const { rows } = recoveryRows(
      state([
        record(reply("In a thread", "thread-1"), { target: { kind: "thread", id: "thread-1" } }),
        record(reply("Waiting", null), { target: null, dependsOn: "op-x" }),
        record(
          { operation: "react", args: { messageId: "m", emoji: "👍", state: "added" } },
          { messageId: null, target: { kind: "thread", id: "thread-2" } },
        ),
      ]),
      ME,
    );
    expect(rows.map((row) => [row.streamId, row.threadId])).toEqual([
      [null, "thread-1"],
      [null, null],
      [null, "thread-2"],
    ]);
  });

  it("list a saved reaction a read since shows otherwise, with what it asks for, and no other saved reaction", () => {
    const saved = (
      emoji: string,
      reaction: "added" | "removed",
      fields: Partial<OutboxRecord> = {},
    ) =>
      record(
        { operation: "react", args: { messageId: "m", emoji, state: reaction } },
        {
          messageId: null,
          target: { kind: "thread", id: "thread-2" },
          stage: "saved",
          attempted: true,
          result: { kind: "saved", threadId: "thread-2", messageId: null },
          ...fields,
        },
      );
    const doubted = saved(" 👍", "added");
    const waiting = saved("🎉", "removed");
    const another = saved("👀", "added", { accountId: "u-2" });
    const { rows } = recoveryRows(
      state([doubted, waiting, another], [], [doubted.operationId, another.operationId]),
      ME,
    );
    expect(rows).toEqual([
      {
        workspaceId: "ws-1",
        streamId: null,
        threadId: "thread-2",
        mark: expect.objectContaining({
          operationId: doubted.operationId,
          state: { kind: "saved" },
        }),
        reaction: {
          emoji: "👍",
          state: "added",
          mark: expect.objectContaining({ operationId: doubted.operationId }),
        },
      },
    ]);
  });
});

describe("replies on this phone", () => {
  it("wait in the stream under the outbox post or send they reply to, until they have a thread", () => {
    const parent = record(post("Plans"));
    const waiting = record(reply("Count me in", null), {
      target: null,
      dependsOn: parent.operationId,
    });
    const elsewhere = record(reply("Other chat", null), { target: null, dependsOn: "op-other" });
    const rows = streamRows(state([parent, waiting, elsewhere]), HERE, "group-1", new Set());
    expect(rows.map((row) => [row.lane, row.mark.body])).toEqual([
      ["posts", "Plans"],
      ["reply", "Count me in"],
    ]);
    expect(rows[1]?.waitsFor).toBe(rows[0]?.messageId);
  });

  it("show in a Group's lane only with the post or send they wait for, whether the read or this phone has it", () => {
    const shownPost = record(post("Saved plans"), { messageId: "m-saved" });
    const shownReply = record(reply("Still waiting", null), {
      target: null,
      dependsOn: shownPost.operationId,
    });
    const chat = record(send("Lunch?"));
    const chatReply = record(reply("Yes", null), { target: null, dependsOn: chat.operationId });
    const newPost = record(post("Trip"));
    const postReply = record(reply("Count me in", null), {
      target: null,
      dependsOn: newPost.operationId,
    });
    const read = new Map([["m-saved", "posts" as const]]);
    const rows = streamRows(
      state([shownPost, shownReply, chat, chatReply, newPost, postReply]),
      HERE,
      "group-1",
      new Set(read.keys()),
    );
    const bodies = (lane: "posts" | "chat") =>
      laneRows(rows, lane, read).map((row) => row.mark.body);
    expect(bodies("posts")).toEqual(["Still waiting", "Trip", "Count me in"]);
    expect(bodies("chat")).toEqual(["Lunch?", "Yes"]);
  });

  it("move to their thread once the outbox gives them one", () => {
    const parent = record(send("Lunch?"), {
      stage: "saved",
      attempted: true,
      result: { kind: "saved", threadId: "thread-1", messageId: "message-lunch" },
    });
    const bound = record(reply("Yes", "thread-1"), {
      target: { kind: "thread", id: "thread-1" },
      dependsOn: parent.operationId,
    });
    const all = state([parent, bound]);
    expect(streamRows(all, HERE, "group-1", new Set()).map((row) => row.mark.body)).toEqual([
      "Lunch?",
    ]);
    expect(threadRows(all, HERE, "thread-1", new Set()).map((row) => row.mark.body)).toEqual([
      "Yes",
    ]);
  });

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

  it("can wait for a post or send that isn't refused or missing, and for no reply", () => {
    const rows = streamRows(
      state([
        record(send("Waiting")),
        record(send("Withheld"), { withheld: true }),
        record(send("Saved"), {
          stage: "saved",
          result: { kind: "saved", threadId: "thread-9", messageId: null },
        }),
        record(send("Refused"), {
          stage: "refused",
          result: { kind: "refused", reason: "too old", threadId: null, winnerMessageId: null },
        }),
        record(send("Missing"), { stage: "refused", result: { kind: "missing", reason: "gone" } }),
      ]),
      HERE,
      "group-1",
      new Set(),
    );
    expect(rows.map((row) => [row.mark.body, row.replyable, row.threadId])).toEqual([
      ["Waiting", true, null],
      ["Withheld", true, null],
      ["Saved", true, "thread-9"],
      ["Refused", false, null],
      ["Missing", false, null],
    ]);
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

  it("mark nothing for what still sends, was saved, lost to another answer, a reaction, or another workspace", () => {
    const chats = unsentChats(
      state([
        record(send("waiting")),
        record(send("held"), { stage: "sending", attempted: true, held: "offline" }),
        record(send("stalled"), { stage: "stalled", attempted: true }),
        record(reply("lost", "thread-3"), {
          ...refused,
          result: {
            kind: "refused",
            reason: "already answered",
            threadId: null,
            winnerMessageId: null,
          },
        }),
        record(
          { operation: "react", args: { messageId: "m", emoji: "👍", state: "added" } },
          refused,
        ),
        record(send("elsewhere"), { ...refused, workspaceId: "ws-2" }),
        record(send("stopped after a request"), {
          stage: "sending",
          attempted: true,
          withheld: true,
        }),
      ]),
      HERE,
      groups,
    );
    expect([...chats]).toEqual([]);
  });
});
