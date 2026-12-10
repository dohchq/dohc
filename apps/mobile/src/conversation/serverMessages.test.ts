import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../server/workspaceReads";
import {
  conversationItems,
  feedItems,
  localMessage,
  bodyBlocks,
  bodySegments,
  localAuthor,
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

  it("starts a new run and day divider across local midnight even within 5 minutes", () => {
    const beforeMidnight = new Date(2026, 10, 4, 23, 59).getTime();
    const afterMidnight = new Date(2026, 10, 5, 0, 1).getTime();
    const items = conversationItems(
      [
        serverMessage({ ...entry("m1", "human", "Maya", 0), createdAtMs: beforeMidnight }, null, [
          "#000000",
        ]),
        serverMessage({ ...entry("m2", "human", "Maya", 0), createdAtMs: afterMidnight }, null, [
          "#000000",
        ]),
      ],
      afterMidnight,
    );
    expect(items.filter((item) => item.type === "day")).toHaveLength(2);
    expect(items.filter((item) => item.type === "message").map((item) => item.continued)).toEqual([
      false,
      false,
    ]);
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

  it("leaves a handle in code as text", () => {
    expect(bodySegments("`@Ice`", candidates)).toEqual([{ text: "`@Ice`" }]);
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

describe("localAuthor", () => {
  it("draws this phone's own message as the server will draw it once saved", () => {
    const fills = ["#111111", "#222222", "#333333"];
    const local = localAuthor(" Ice ", fills);
    const saved = serverMessage(entry("m", "human", "Ice", 0), null, fills).author;
    expect({ ...local, id: saved.id }).toEqual(saved);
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
  it("keeps its object while the read keeps the message's and its replies", () => {
    const message = entry("m1", "human", "Maya", 0);
    const fills = ["#000000"];
    const first = serverMessage(message, { count: 2, lastMs: at }, fills);
    expect(serverMessage(message, { count: 2, lastMs: at }, fills)).toBe(first);
    expect(serverMessage(message, { count: 3, lastMs: at }, fills)).not.toBe(first);
    expect(serverMessage({ ...message }, { count: 3, lastMs: at }, fills)).toEqual(
      serverMessage(message, { count: 3, lastMs: at }, fills),
    );
  });
});
