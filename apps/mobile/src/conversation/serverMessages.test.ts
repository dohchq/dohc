import { chatWords } from "@dohc/interface-words/notices";
import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../server/workspaceReads";
import {
  asPost,
  bodyBlocks,
  bodySegments,
  conversationItems,
  feedItems,
  localMessage,
  reconcileUnreadSeen,
  segmentWords,
  serverMessage,
} from "./serverMessages";

const at = new Date(2026, 10, 5, 12, 0).getTime();
const entry = (
  id: string,
  authorKind: ChatMessage["authorKind"],
  authorName: string,
  minutes: number,
): ChatMessage => ({
  id,
  threadId: "thread-1",
  authorKind,
  authorName,
  body: id,
  createdAtMs: at + minutes * 60_000,
  parentMessageId: null,
  attachments: [],
  needsDecision: false,
  decisionState: null,
  options: [],
  optionDetails: [],
  chosenOption: null,
  resolvedByMessageId: null,
  reactions: [],
});
const continued = (...entries: ChatMessage[]) =>
  conversationItems(
    entries.map((item) => serverMessage(item, null, ["#000000"])),
    at,
  ).flatMap((item) => (item.type === "message" ? [item.continued] : []));

describe("a conversation's outbox messages", () => {
  it("follow the server's, each with its own byline, keyed by the ID the server will give it", () => {
    const you = { id: "local:you", name: "You", kind: "person" as const };
    const mine = localMessage(
      {
        messageId: "message-1",
        lane: "chat",
        mark: { operationId: "op-1", state: { kind: "waiting" }, attempted: false, body: "Hi" },
        replyable: true,
        threadId: null,
      },
      you,
    );
    // A reply to it waits for the outbox's record, and names the message it will make.
    expect(mine.replyable).toEqual({ operationId: "op-1", messageId: "message-1", threadId: null });
    const items = conversationItems(
      [serverMessage(entry("m1", "human", "You", 0), null, ["#000000"])],
      at,
      [mine],
    ).flatMap((item) => (item.type === "message" ? [[item.key, item.continued]] : []));
    expect(items).toEqual([
      ["m1", false],
      ["message-1", false],
    ]);
  });
});

describe("a conversation's runs", () => {
  it("join a follow-up from the same author within 5 minutes", () => {
    expect(
      continued(
        entry("m1", "human", "Maya", 0),
        entry("m2", "human", "Maya", 4),
        entry("m3", "human", "Maya", 10),
      ),
    ).toEqual([false, true, false]);
  });

  it("keep a person and an agent with the same name apart", () => {
    expect(
      continued(
        entry("m1", "human", "Nova", 0),
        entry("m2", "agent", "Nova", 1),
        entry("m3", "agent", "Nova", 2),
      ),
    ).toEqual([false, false, true]);
    expect(
      continued(entry("m1", "automation", "Nova", 0), entry("m2", "human", "Nova", 1)),
    ).toEqual([false, false]);
  });
});

describe("bodySegments", () => {
  const candidates = [
    { id: "ice", kind: "user" as const, handle: "Ice", label: "Ice", connected: false },
    { id: "claude", kind: "agent" as const, handle: "Claude", label: "Claude", connected: false },
  ];

  it("draws each @handle that names a candidate as a mention, as written", () => {
    expect(bodySegments("Can @ice and @Claude join? @Nobody", candidates)).toEqual([
      { text: "Can " },
      { mention: "ice" },
      { text: " and " },
      { mention: "Claude", agent: true },
      { text: " join? @Nobody" },
    ]);
  });

  it("draws each file link as its file, and a name inside a file's name as text", () => {
    expect(
      bodySegments("See @[trip/plan@Ice.pdf] and @[notes.md#Day 1], @Ice", candidates),
    ).toEqual([
      { text: "See " },
      { file: "trip/plan@Ice.pdf" },
      { text: " and " },
      { file: "notes.md", heading: "Day 1" },
      { text: ", " },
      { mention: "Ice" },
    ]);
  });

  it("draws each work link as its link, to be named once the server says where it opens", () => {
    const ref = "A".repeat(43);
    expect(bodySegments(`See @[work:${ref}] now`, candidates)).toEqual([
      { text: "See " },
      { work: ref },
      { text: " now" },
    ]);
    expect(segmentWords({ work: ref })).toBe(`@[work:${ref}]`);
  });
});

describe("bodyBlocks", () => {
  it("puts each picture on its own line, and keeps other files among the words", () => {
    expect(
      bodyBlocks(
        bodySegments("Here are the photos\n@[trip/a.png] @[trip/b.JPG] @[trip/c.mp4] @[d.svg]", []),
      ),
    ).toEqual([
      { kind: "words", segments: [{ text: "Here are the photos" }] },
      { kind: "picture", path: "trip/a.png" },
      { kind: "picture", path: "trip/b.JPG" },
      { kind: "files", files: [{ path: "trip/c.mp4" }, { path: "d.svg" }] },
    ]);
  });
});

describe("a deleted message", () => {
  it("keeps its author and time, and shows none of what it held", () => {
    const deleted = serverMessage(
      {
        ...entry("m", "human", "Ice", 0),
        body: "Gone",
        attachments: [{ objectId: "object-1", pathHint: "a.png" }],
        needsDecision: true,
        decisionState: "open",
        options: ["Yes", "No"],
        optionDetails: [null, null],
        deletedAtMs: at,
      },
      null,
      ["#000000"],
    );
    expect(deleted).toMatchObject({ id: "m", deleted: true, body: [] });
    expect(deleted.author.name).toBe("Ice");
    expect(deleted).not.toHaveProperty("attachments");
    expect(deleted.decision ?? null).toBeNull();
    const post = asPost({ ...deleted, post: true }, "Travel", at);
    expect(post.title?.map(segmentWords).join("") ?? "").toBe("");
    expect(post.body.map(segmentWords).join("")).toBe("");
  });
});

describe("a posts Group's feed", () => {
  const post = (id: string, body: string, minutes = 0) => ({
    ...serverMessage({ ...entry(id, "human", "Maya", minutes), body }, null, ["#000000"]),
    post: true as const,
  });

  it("puts this phone's posts first, newest first with the replies that wait for each, then the server's", () => {
    const waiting = (id: string, waitsFor?: string) => {
      const { post: _post, ...reply } = post(id, "Me too");
      return waitsFor ? { ...reply, waitsFor } : reply;
    };
    const items = feedItems(
      [post("p1", "a", 0), post("p2", "b", 1)],
      [post("l1", "c"), post("l2", "d"), waiting("r1", "l1"), waiting("answer")],
    );
    expect(
      items.map((item) => (item.type === "message" ? [item.key, item.continued] : [])),
    ).toEqual([
      ["l2", false],
      ["l1", false],
      ["r1", false],
      ["answer", false],
      ["p2", false],
      ["p1", false],
    ]);
  });
});

describe("a server message drawn again", () => {
  it("draws a question's card again with the replies a read shows", () => {
    const question: ChatMessage = {
      ...entry("q1", "agent", "Scout", 0),
      needsDecision: true,
      decisionState: "resolved",
      options: ["Yes", "No"],
      optionDetails: [null, null],
      chosenOption: null,
      resolvedByMessageId: "r1",
    };
    const before = serverMessage(question, null, ["#000000"], () => undefined);
    const after = serverMessage(question, null, ["#000000"], (id) =>
      id === "r1" ? { authorName: "Maya", body: chatWords.declineBody } : undefined,
    );
    expect(before.decision?.state).toEqual({ kind: "answered", chosen: null });
    expect(after.decision?.state).toEqual({ kind: "answered", chosen: null, declined: true });
  });
});

describe("the New line", () => {
  const messages = () =>
    [
      entry("m1", "human", "Maya", 0),
      entry("m2", "human", "Maya", 1),
      entry("m3", "human", "Maya", 2),
    ].map((item) => serverMessage(item, null, ["#000000"]));
  const shape = (items: ReturnType<typeof conversationItems>) =>
    items.flatMap<readonly [string, number | boolean]>((item) =>
      item.type === "unread"
        ? [["unread", item.count]]
        : item.type === "message"
          ? [[item.key, item.continued]]
          : [],
    );

  it("sits above the first unread message, which starts its own run", () => {
    expect(shape(conversationItems(messages(), at, [], { firstId: "m2", count: 2 }))).toEqual([
      ["m1", false],
      ["unread", 2],
      ["m2", false],
      ["m3", true],
    ]);
  });

  it("reconciles the unread pill for offscreen-above, already-visible, anchored-below, and sticky-seen states", () => {
    const unread = { firstId: "m2", count: 2 };
    const items = conversationItems(messages(), at, [], unread);
    const unreadIndex = items.findIndex((item) => item.type === "unread");
    expect(unreadIndex).toBe(2);
    expect(items[unreadIndex]?.key).toBe("unread:m2");

    // Late-arriving unread with only the bottom row viewable marks away immediately.
    const away = reconcileUnreadSeen(null, unread, items, unreadIndex, new Set(["m3"]));
    expect(away).toEqual({ unread, state: "away" });
    // Unchanged scroll below the New line keeps referential identity.
    expect(reconcileUnreadSeen(away, unread, items, unreadIndex, new Set(["m3"]))).toBe(away);
    // Flinging past the New line from below marks it seen so scrolling back down doesn't flicker the pill.
    expect(reconcileUnreadSeen(away, unread, items, unreadIndex, new Set(["m1"]))).toEqual({
      unread,
      state: "seen",
    });
    // Viewing either this boundary's unread divider or its first unread message marks seen and stays sticky.
    const seen = reconcileUnreadSeen(
      away,
      unread,
      items,
      unreadIndex,
      new Set(["unread:m2", "m2"]),
    );
    expect(seen).toEqual({ unread, state: "seen" });
    expect(reconcileUnreadSeen(seen, unread, items, unreadIndex, new Set(["m3"]))).toBe(seen);
    expect(reconcileUnreadSeen(null, unread, items, unreadIndex, new Set(["m2", "m3"]))).toEqual({
      unread,
      state: "seen",
    });
    // Viewing above the New line on initial open (as in a thread opened at its post) keeps the upward pill hidden.
    expect(reconcileUnreadSeen(null, unread, items, unreadIndex, new Set(["m1"]))).toBeNull();
    // Stale keys from another conversation, including another unread boundary's divider key, leave state untouched.
    expect(
      reconcileUnreadSeen(null, unread, items, unreadIndex, new Set(["unread:old", "other"])),
    ).toBeNull();
  });
});
