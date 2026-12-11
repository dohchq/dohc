import { chatWords } from "@dohc/interface-words/notices";
import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../server/workspaceReads";
import {
  asPost,
  bodyBlocks,
  bodySegments,
  conversationItems,
  directUnread,
  feedItems,
  localAuthor,
  localMessage,
  nextUnreadLatch,
  reconcileUnreadSeen,
  segmentWords,
  serverMessage,
  streamUnread,
  threadUnread,
  timeOf,
  withLinks,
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

  it("keep two people with the same name apart by their accounts", () => {
    expect(
      continued(
        { ...entry("m1", "human", "Sam", 0), authorUserId: "account-a" },
        { ...entry("m2", "human", "Sam", 1), authorUserId: "account-b" },
        { ...entry("m3", "human", "Sam", 2), authorUserId: "account-b" },
      ),
    ).toEqual([false, false, true]);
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

  it("keeps a message that names nobody as it was", () => {
    const message = serverMessage(entry("hello", "human", "Ice", 0), null, ["#000000"]);
    expect(withLinks(message, candidates)).toBe(message);
    const named = serverMessage({ ...entry("m", "human", "Ice", 0), body: "@Ice" }, null, [
      "#000000",
    ]);
    expect(withLinks(named, candidates).body).toEqual([{ mention: "Ice" }]);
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

  it("leaves a file link in code as text", () => {
    expect(bodySegments("```\n@[a.png]\n```", [])).toEqual([{ text: "```\n@[a.png]\n```" }]);
  });

  it("draws a message with a file but no mention", () => {
    const message = serverMessage(
      { ...entry("m", "human", "Ice", 0), body: "@[image-1.png]" },
      null,
      ["#000000"],
    );
    expect(withLinks(message, []).body).toEqual([{ file: "image-1.png" }]);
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

  it("keeps a file named inside a sentence among its words", () => {
    expect(bodyBlocks(bodySegments("See @[plan.pdf] before Friday", []))).toEqual([
      {
        kind: "words",
        segments: [{ text: "See " }, { file: "plan.pdf" }, { text: " before Friday" }],
      },
    ]);
  });

  it("draws a picture link with a heading as a chip", () => {
    expect(bodyBlocks(bodySegments("@[a.png#Top]", []))).toEqual([
      { kind: "files", files: [{ path: "a.png", heading: "Top" }] },
    ]);
  });

  it("keeps a line of files between words as a row of files", () => {
    expect(bodyBlocks(bodySegments("Itinerary below\n@[trip/plan.pdf]\nThoughts?", []))).toEqual([
      { kind: "words", segments: [{ text: "Itinerary below" }] },
      { kind: "files", files: [{ path: "trip/plan.pdf" }] },
      { kind: "words", segments: [{ text: "Thoughts?" }] },
    ]);
  });

  it("keeps a line with a mention and a file among the words", () => {
    const ice = [
      { id: "ice", kind: "user" as const, handle: "Ice", label: "Ice", connected: false },
    ];
    expect(bodyBlocks(bodySegments("@Ice @[trip/plan.pdf]", ice))).toEqual([
      { kind: "words", segments: [{ mention: "Ice" }, { text: " " }, { file: "trip/plan.pdf" }] },
    ]);
  });

  it("keeps the words' leading spaces at the start of the message", () => {
    expect(bodyBlocks(bodySegments("    const x = 1;\n@[a.pdf]", []))).toEqual([
      { kind: "words", segments: [{ text: "    const x = 1;" }] },
      { kind: "files", files: [{ path: "a.pdf" }] },
    ]);
    expect(bodyBlocks(bodySegments("    @[a.pdf] is here", []))).toEqual([
      { kind: "words", segments: [{ text: "    " }, { file: "a.pdf" }, { text: " is here" }] },
    ]);
  });

  it("keeps the words' own line breaks", () => {
    expect(bodyBlocks(bodySegments("One\n\nTwo @[a.pdf]", []))).toEqual([
      {
        kind: "words",
        segments: [
          { text: "One" },
          { text: "\n" },
          { text: "\n" },
          { text: "Two " },
          { file: "a.pdf" },
        ],
      },
    ]);
  });

  it("names a file by its name in an excerpt", () => {
    expect(bodySegments("Look @[trip/a.png]", []).map(segmentWords).join("")).toBe("Look a.png");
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

describe("localAuthor", () => {
  it("draws this phone's own message as the server will draw it once saved", () => {
    const fills = ["#111111", "#222222", "#333333"];
    const local = localAuthor(" Ice ", fills);
    const saved = serverMessage(entry("m", "human", "Ice", 0), null, fills).author;
    expect({ ...local, id: saved.id }).toEqual(saved);
  });

  it("names it as the server normalizes the account's name, and You until the name is read", () => {
    const fills = ["#111111"];
    expect(localAuthor("  Ice   de  Vera ", fills).name).toBe("Ice de Vera");
    expect(localAuthor(null, fills).name).toBe("Unnamed");
    expect(localAuthor(undefined, fills).name).toBe("You");
  });
});

describe("a posts Group's feed", () => {
  const post = (id: string, body: string, minutes = 0) => ({
    ...serverMessage({ ...entry(id, "human", "Maya", minutes), body }, null, ["#000000"]),
    post: true as const,
  });
  const words = (message: ReturnType<typeof asPost>) => ({
    title: message.title,
    body: message.body,
  });

  it("heads a post with its title, and with its first line when the title is derived or unknown", () => {
    const body = "Flights are booked\nWe land at 10:40.";
    expect(words(asPost(post("p", body), "Travel", at))).toEqual({
      title: [{ text: "Travel" }],
      body: [{ text: body }],
    });
    for (const title of ["Flights are booked", "", undefined])
      expect(words(asPost(post("p", body), title, at)), String(title)).toEqual({
        title: [{ text: "Flights are booked" }],
        body: [{ text: "We land at 10:40." }],
      });
    expect(words(asPost(post("p", "One line"), undefined, at))).toEqual({
      title: [{ text: "One line" }],
      body: [{ text: "" }],
    });
  });

  it("times a post by the clock today and by its day before that", () => {
    expect(asPost(post("p", "Hi"), undefined, at).at).toBe(
      serverMessage(entry("p", "human", "Maya", 0), null, []).at,
    );
    expect(asPost(post("p", "Hi", -2 * 24 * 60), undefined, at).at).toBe(
      new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(
        at - 2 * 86_400_000,
      ),
    );
  });

  it("draws mentions and files in a post's heading as in its text", () => {
    const linked = withLinks(asPost(post("p", "@Ice see @[plan.md]\nThanks"), undefined, at), [
      { id: "ice", kind: "user", handle: "Ice", label: "Ice", connected: false },
    ]);
    expect(linked.title).toEqual([{ mention: "Ice" }, { text: " see " }, { file: "plan.md" }]);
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

describe("a message's time", () => {
  it("formats every moment of a minute as the clock does, past the times it keeps", () => {
    const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
    for (let minute = 0; minute < 700; minute += 1) {
      const start = at + minute * 60_000;
      expect(timeOf(start)).toBe(clock.format(start));
      expect(timeOf(start + 59_999)).toBe(clock.format(start + 59_999));
    }
    expect(timeOf(at + 30_000)).toBe(clock.format(at + 30_000));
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

  it("carries reported agent details without guessing connected vs owned", () => {
    const fills = ["#000000"];
    const reported = serverMessage(
      {
        ...entry("a1", "agent", "Scout", 0),
        authorReported: { product: "Claude Code", version: "2.1", model: "Opus" },
      },
      null,
      fills,
    );
    expect(reported.author).toEqual({
      id: "agent:Scout",
      name: "Scout",
      kind: "agent",
      reported: { product: "Claude Code", version: "2.1", model: "Opus" },
    });

    const plain = serverMessage(entry("a2", "agent", "Nova", 1), null, fills);
    expect(plain.author).toEqual({ id: "agent:Nova", name: "Nova", kind: "agent" });
  });
});

describe("a file link the message attached", () => {
  const attached = (body: string, attachments: ChatMessage["attachments"]) =>
    withLinks(serverMessage({ ...entry("m", "human", "Ice", 0), body, attachments }, null, []), [])
      .body;

  it("keeps the attached file's object, exact path first, then without edge spaces", () => {
    expect(
      attached("@[a.pdf] @[ b.png ] @[c.md] @[a.pdf]", [
        { objectId: "obj-b", pathHint: "b.png" },
        { objectId: "obj-a", pathHint: "a.pdf" },
        { objectId: null, pathHint: "c.md" },
      ]),
    ).toEqual([
      { file: "a.pdf", objectId: "obj-a" },
      { text: " " },
      { file: " b.png ", objectId: "obj-b" },
      { text: " " },
      { file: "c.md" },
      { text: " " },
      { file: "a.pdf", objectId: "obj-a" },
    ]);
  });

  it("gives an exact path its attachment before a trimmed one takes it", () => {
    expect(attached("@[ a.pdf ] @[a.pdf]", [{ objectId: "obj-a", pathHint: "a.pdf" }])).toEqual([
      { file: " a.pdf " },
      { text: " " },
      { file: "a.pdf", objectId: "obj-a" },
    ]);
  });

  it("carries its object to the picture or file row it draws as", () => {
    const body = attached("@[trip/a.png]\n@[plan.pdf#Day 1]", [
      { objectId: "obj-a", pathHint: "trip/a.png" },
      { objectId: "obj-p", pathHint: "plan.pdf" },
    ]);
    expect(bodyBlocks(body)).toEqual([
      { kind: "picture", path: "trip/a.png", objectId: "obj-a" },
      { kind: "files", files: [{ path: "plan.pdf", heading: "Day 1", objectId: "obj-p" }] },
    ]);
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

  it("follows the day line when the first unread message starts a day", () => {
    const items = conversationItems(messages(), at, [], { firstId: "m1", count: 3 });
    expect(items.slice(0, 3).map((item) => item.type)).toEqual(["day", "unread", "message"]);
  });

  it("shows nowhere without unread messages or when the message isn't loaded", () => {
    for (const unread of [null, { firstId: "m2", count: 0 }, { firstId: "gone", count: 1 }])
      expect(
        conversationItems(messages(), at, [], unread).some((item) => item.type === "unread"),
      ).toBe(false);
  });

  it("finds the stream boundary per thread and with full stream positions", () => {
    const chatItem = (id: string, minute: number, threadId = "thread-1", createdAtMs?: number) => {
      const base = entry(id, "human", "Maya", minute);
      const message = { ...base, threadId, ...(createdAtMs === undefined ? {} : { createdAtMs }) };
      return {
        lane: "chat" as const,
        message,
        position: { lane: "chat" as const, id: message.id, createdAtMs: message.createdAtMs },
        replyCount: 0,
        lastReplyAtMs: null,
      };
    };
    const postItem = (messageId: string, threadId: string, createdAtMs: number, replyCount = 0) => {
      const message = { ...entry(messageId, "human", "Maya", 0), threadId, createdAtMs };
      return {
        lane: "posts" as const,
        message,
        position: { lane: "posts" as const, id: threadId, createdAtMs },
        replyCount,
        lastReplyAtMs: null,
      };
    };

    const stream = [chatItem("m1", 0), chatItem("m2", 1), chatItem("m3", 2)];
    expect(streamUnread(stream, null, {})).toBeNull();
    expect(streamUnread(stream, null, { "thread-1": 3 })).toEqual({ firstId: "m1", count: 3 });
    expect(
      streamUnread(stream, { lane: "chat", id: "m1", createdAtMs: at }, { "thread-1": 2 }),
    ).toEqual({
      firstId: "m2",
      count: 2,
    });
    expect(
      streamUnread(
        stream,
        { lane: "chat", id: "m3", createdAtMs: at + 120_000 },
        { "thread-1": 1 },
      ),
    ).toBeNull();
    expect(
      streamUnread(
        stream,
        { lane: "chat", id: "older", createdAtMs: at - 60_000 },
        { "thread-1": 5 },
      ),
    ).toEqual({
      firstId: "m1",
      count: 3,
    });

    // A newer read post does not hide earlier unread chat messages when every message of that chat thread is shown.
    const mixed = [chatItem("m1", 0), chatItem("m2", 1), postItem("pm1", "post-1", at + 120_000)];
    expect(
      streamUnread(
        mixed,
        { lane: "posts", id: "post-1", createdAtMs: at + 120_000 },
        { "thread-1": 1 },
        { "thread-1": 2 },
      ),
    ).toEqual({
      firstId: "m2",
      count: 1,
    });

    // When a chat thread has hidden replies (messagesByThread > shown items) and readPosition is on a post,
    // unread replies do not pull the New line above already-read top-level messages.
    const chatWithReplies = [
      chatItem("m1", 0),
      chatItem("m2", 1),
      chatItem("m3", 2),
      chatItem("m4", 21),
    ];
    expect(
      streamUnread(
        chatWithReplies,
        { lane: "posts", id: "post-1", createdAtMs: at + 10 * 60_000 },
        { "thread-1": 2 },
        { "thread-1": 5 },
      ),
    ).toEqual({
      firstId: "m4",
      count: 1,
    });
    expect(
      streamUnread(
        chatWithReplies.slice(0, 3),
        { lane: "posts", id: "post-1", createdAtMs: at + 10 * 60_000 },
        { "thread-1": 2 },
        { "thread-1": 5 },
      ),
    ).toBeNull();

    // Same-millisecond tie-breakers: posts sort before chat, and IDs break ties within a lane.
    const sameMsPostAndChat = [postItem("pm1", "post-1", at), chatItem("m1", 0, "thread-1", at)];
    expect(
      streamUnread(
        sameMsPostAndChat,
        { lane: "posts", id: "post-1", createdAtMs: at },
        { "thread-1": 1 },
        { "thread-1": 1 },
      ),
    ).toEqual({ firstId: "m1", count: 1 });

    const sameMsChats = [chatItem("m-a", 0, "thread-1", at), chatItem("m-b", 0, "thread-1", at)];
    expect(
      streamUnread(
        sameMsChats,
        { lane: "chat", id: "m-a", createdAtMs: at },
        { "thread-1": 1 },
        { "thread-1": 2 },
      ),
    ).toEqual({ firstId: "m-b", count: 1 });

    const sameMsPosts = [postItem("pm9", "post-a", at), postItem("pm1", "post-b", at)];
    expect(
      streamUnread(sameMsPosts, { lane: "posts", id: "post-a", createdAtMs: at }, { "post-b": 1 }),
    ).toEqual({ firstId: "pm1", count: 1 });

    // A read post with unread replies inside its thread does not mark the post itself unread in the stream.
    expect(
      streamUnread(
        [postItem("pm1", "post-1", at, 3)],
        { lane: "posts", id: "post-1", createdAtMs: at },
        { "post-1": 2 },
        { "post-1": 4 },
      ),
    ).toBeNull();

    // Unread replies inside a single chat thread do not pull the divider back above readPosition.
    expect(
      streamUnread(
        [chatItem("m1", 0), chatItem("m2", 1)],
        { lane: "chat", id: "m1", createdAtMs: at },
        { "thread-1": 3 },
        { "thread-1": 4 },
      ),
    ).toEqual({ firstId: "m2", count: 1 });
  });

  it("clamps thread unread counts to the loaded window", () => {
    const thread = [{ id: "m1" }, { id: "m2" }, { id: "m3" }];
    expect(threadUnread(thread, 0)).toBeNull();
    expect(threadUnread(thread, 2)).toEqual({ firstId: "m2", count: 2 });
    expect(threadUnread(thread, 10)).toEqual({ firstId: "m1", count: 3 });
  });

  it("skips your own newer messages in a DM and clamps to loaded messages from the other person", () => {
    const dm = [
      { messageId: "d1", authorId: "other" },
      { messageId: "d2", authorId: "me" },
      { messageId: "d3", authorId: "other" },
      { messageId: "d4", authorId: "me" },
    ];
    expect(directUnread(dm, "me", 0)).toBeNull();
    expect(directUnread(dm, "me", 1)).toEqual({ firstId: "d3", count: 1 });
    expect(directUnread(dm, "me", 2)).toEqual({ firstId: "d1", count: 2 });
    expect(directUnread(dm, "me", 9)).toEqual({ firstId: "d1", count: 2 });
    expect(directUnread([{ messageId: "d1", authorId: "me" }], "me", 1)).toBeNull();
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

  it("latches cached read-up streams immediately and clears a prior key when switching away", () => {
    // Opened from cache with nothing unread (no fresh read pending -> final = true): latches null so a live arrival never adds New.
    const settled = nextUnreadLatch(null, "ws:c1:chat", true, () => null, true);
    expect(settled).toEqual({ next: { key: "ws:c1:chat", unread: null }, unread: null });
    const afterArrival = nextUnreadLatch(
      settled.next,
      "ws:c1:chat",
      true,
      () => ({ firstId: "m4", count: 1 }),
      true,
    );
    expect(afterArrival.unread).toBeNull();
    expect(afterArrival.next).toBe(settled.next);

    // Cached read with unreads pending (final = false): null stays unlatched until live read, and switching keys clears prior latch.
    const found = nextUnreadLatch(
      null,
      "ws:a:chat",
      true,
      () => ({ firstId: "m2", count: 2 }),
      false,
    );
    expect(found.unread).toEqual({ firstId: "m2", count: 2 });
    const switchedToPending = nextUnreadLatch(found.next, "ws:b:chat", true, () => null, false);
    expect(switchedToPending).toEqual({ next: null, unread: null });
    const backToA = nextUnreadLatch(switchedToPending.next, "ws:a:chat", true, () => null, true);
    expect(backToA.unread).toBeNull();
  });
});
