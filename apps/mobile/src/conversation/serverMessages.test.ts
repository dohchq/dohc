import { chatMessage } from "../server/testMessages";
import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../server/workspaceReads";
import {
  asPost,
  bodyBlocks,
  bodySegments,
  conversationItems,
  segmentWords,
  serverMessage,
  threadMessages,
} from "./serverMessages";

const at = new Date(2026, 10, 5, 12, 0).getTime();
const entry = (
  id: string,
  authorKind: ChatMessage["authorKind"],
  authorName: string,
  minutes: number,
): ChatMessage =>
  chatMessage({
    id,
    threadId: "thread-1",
    authorKind,
    authorName,
    body: id,
    createdAtMs: at + minutes * 60_000,
  });
const continued = (...entries: ChatMessage[]) =>
  conversationItems(
    entries.map((item) => serverMessage(item, null)),
    at,
  ).flatMap((item) => (item.type === "message" ? [item.continued] : []));

describe("conversation dates", () => {
  it("includes the year on older days", () => {
    const old = serverMessage(
      { ...entry("m1", "human", "Maya", 0), createdAtMs: new Date(2025, 10, 5, 12).getTime() },
      null,
    );
    const label = new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      year: "numeric",
    }).format(new Date(2025, 10, 5, 12));
    expect(conversationItems([old], at)[0]).toMatchObject({ type: "day", label });
    expect(asPost(old, undefined, at).at).toBe(label);
  });
});

describe("a conversation's runs", () => {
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

it("reuses an unchanged thread reply without carrying its quote into a stream", () => {
  const parent = chatMessage({ id: "first", body: "@Maya Cover? @[drafts/cover.png]" });
  const reply = chatMessage({ id: "second", parentMessageId: parent.id, body: "Yes" });
  const thread = { kind: "thread", id: "t1", title: "", messages: [parent, reply] } as const;
  const row = threadMessages(thread).bases![1]!;
  expect(row.replyContext).toContain("@Maya Cover?");
  expect(row.replyContext).not.toContain("drafts");
  const refreshed = { ...thread, messages: [...thread.messages, chatMessage({ id: "third" })] };
  expect(threadMessages(refreshed).bases![1]).toBe(row);
  expect(serverMessage(reply, null).replyContext).toBeUndefined();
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

describe("the New line", () => {
  const messages = () =>
    [
      entry("m1", "human", "Maya", 0),
      entry("m2", "human", "Maya", 1),
      entry("m3", "human", "Maya", 2),
    ].map((item) => serverMessage(item, null));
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
});
