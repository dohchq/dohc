import { describe, expect, it } from "vitest";
import { createServerClient } from "./client";
import { testServer } from "./testServer";
import {
  markThreadRead,
  readChats,
  readFileChats,
  readStream,
  readStreamLanes,
  readThread,
} from "./workspaceReads";

// The phone's chat reads keep what later controls need: a reply's parent, attachments, a question or poll with its
// answer, reactions, and the account's unread counts and read place, each checked before it is kept. A field that fails
// a check fails the whole read.

const answered = (result: unknown) => ({
  status: 200,
  body: { ok: true, result, cursor: "0.1.1" },
});

const raw = (more: Record<string, unknown> = {}) => ({
  id: "message-2",
  threadId: "thread-1",
  authorKind: "human",
  authorDisplayName: "Maya Chen",
  body: "Alfama",
  createdAtMs: 5,
  attachments: [],
  needsDecision: false,
  ...more,
});

const poll = raw({
  id: "message-1",
  authorKind: "agent",
  authorDisplayName: "Nova",
  body: "Alfama or Baixa?",
  needsDecision: true,
  decisionState: "resolved",
  options: ["Alfama", "Baixa"],
  optionDetails: ["Closer to the river", null],
  chosenOption: "Alfama",
  resolvedByMessageId: "message-2",
  attachments: [
    { objectId: "object-plan", pathHint: "docs/plan.md" },
    { pathHint: "docs/gone.md" },
  ],
  reactions: [
    {
      emoji: "👍",
      authorId: "user-maya",
      authorKind: "human",
      authorDisplayName: "Maya Chen",
      atMs: 7,
    },
  ],
});
const answer = raw({ parentMessageId: "message-1", authorUserId: "user-maya" });

const kept = {
  poll: {
    id: "message-1",
    threadId: "thread-1",
    authorKind: "agent",
    authorName: "Nova",
    body: "Alfama or Baixa?",
    createdAtMs: 5,
    parentMessageId: null,
    needsDecision: true,
    decisionState: "resolved",
    options: ["Alfama", "Baixa"],
    optionDetails: ["Closer to the river", null],
    chosenOption: "Alfama",
    resolvedByMessageId: "message-2",
    attachments: [
      { objectId: "object-plan", pathHint: "docs/plan.md" },
      { objectId: null, pathHint: "docs/gone.md" },
    ],
    reactions: [
      { emoji: "👍", authorId: "user-maya", authorKind: "human", authorName: "Maya Chen", atMs: 7 },
    ],
  },
  answer: {
    id: "message-2",
    threadId: "thread-1",
    authorKind: "human",
    authorName: "Maya Chen",
    authorUserId: "user-maya",
    body: "Alfama",
    createdAtMs: 5,
    parentMessageId: "message-1",
    needsDecision: false,
    decisionState: null,
    options: [],
    optionDetails: [],
    chosenOption: null,
    resolvedByMessageId: null,
    attachments: [],
    reactions: [],
  },
};

function serve(result: unknown) {
  const server = testServer();
  server.on("POST", "/sync/ws-a/ops/chat", answered(result));
  const client = createServerClient({
    origin: server.origin,
    token: "tok",
    fetch: server.fetch,
    signal: new AbortController().signal,
  });
  return client;
}

const thread = (...messages: unknown[]) => ({
  ok: true,
  thread: { id: "thread-1", title: "Stay", createdAtMs: 1, updatedAtMs: 1 },
  dispatch: { paused: null, lastRun: null },
  messages,
  projection: { path: "p", readOnly: true, text: "" },
});
const stream = (...messages: unknown[]) => ({
  ok: true,
  stream: {
    group: { id: "channel-1", name: "Trip", kind: "group" },
    items: messages.map((message, index) => ({
      position: { createdAtMs: 5, lane: "chat", id: `message-${index}` },
      message,
    })),
    nextBefore: null,
    readPosition: null,
  },
});

describe("a chat read's messages", () => {
  it("never shows a Group picked by name in place of the requested engine id", async () => {
    const other = stream(poll);
    other.stream.group.name = "channel-2";
    const read = await readStream(serve(other), "ws-a", "channel-2", new AbortController().signal);
    expect(read.value).toEqual({ kind: "missing" });
  });

  it("keep a thread's parents, authors' accounts, attachments, decisions and reactions", async () => {
    const read = await readThread(
      serve(thread(poll, answer)),
      "ws-a",
      "thread-1",
      new AbortController().signal,
    );
    expect(read.value).toEqual({
      kind: "thread",
      id: "thread-1",
      title: "Stay",
      messages: [kept.poll, kept.answer],
    });
  });

  it("fail the whole read when any message's new fields don't check", async () => {
    const broken: Array<[label: string, message: unknown]> = [
      ["a parent that isn't an ID", raw({ parentMessageId: 7 })],
      ["an author's account that isn't an ID", raw({ authorUserId: "" })],
      ["no attachments", raw({ attachments: undefined })],
      ["an attachment that isn't an object", raw({ attachments: ["docs/plan.md"] })],
      ["no needsDecision", raw({ needsDecision: undefined })],
      ["a decision state on a message that asks none", raw({ decisionState: "open" })],
      ["a question with no state", raw({ needsDecision: true })],
      ["an unknown state", raw({ needsDecision: true, decisionState: "closed" })],
      [
        "an empty choice",
        raw({ needsDecision: true, decisionState: "open", options: ["Alfama", ""] }),
      ],
      [
        "an explanation for only some choices",
        raw({
          needsDecision: true,
          decisionState: "open",
          options: ["Alfama", "Baixa"],
          optionDetails: ["Closer"],
        }),
      ],
      [
        "a chosen option that isn't text",
        raw({ needsDecision: true, decisionState: "resolved", chosenOption: 1 }),
      ],
      [
        "a winning reply that isn't an ID",
        raw({ needsDecision: true, decisionState: "resolved", resolvedByMessageId: "" }),
      ],
      ["reactions that aren't a list", raw({ reactions: {} })],
      ["a report that isn't an object", raw({ authorReported: "Claude Code" })],
      ["a reported model that isn't text", raw({ authorReported: { model: 5 } })],
      ["an empty reported product", raw({ authorReported: { product: "" } })],
      [
        "a reaction by an automation",
        raw({
          reactions: [
            {
              emoji: "👍",
              authorId: "a",
              authorKind: "automation",
              authorDisplayName: "Bot",
              atMs: 1,
            },
          ],
        }),
      ],
      [
        "a reaction with no time",
        raw({
          reactions: [
            { emoji: "👍", authorId: "a", authorKind: "human", authorDisplayName: "Maya" },
          ],
        }),
      ],
    ];
    for (const [label, message] of broken) {
      await expect(
        readThread(serve(thread(poll, message)), "ws-a", "thread-1", new AbortController().signal),
        label,
      ).rejects.toMatchObject({ problem: "invalid" });
      await expect(
        readStream(serve(stream(poll, message)), "ws-a", "channel-1", new AbortController().signal),
        label,
      ).rejects.toMatchObject({ problem: "invalid" });
    }
  });
});

describe("an agent message's provenance", () => {
  const read = async (message: unknown) =>
    (await readThread(serve(thread(message)), "ws-a", "thread-1", new AbortController().signal))
      .value;
  const agent = (more: Record<string, unknown>) =>
    raw({ authorKind: "agent", authorDisplayName: "Nova", ...more });

  it("keeps everything the client reported", async () => {
    expect(
      await read(
        agent({
          authorReported: { product: "Claude Code", version: "2.1", model: "Claude Opus 5.5" },
        }),
      ),
    ).toMatchObject({
      messages: [
        {
          authorReported: { product: "Claude Code", version: "2.1", model: "Claude Opus 5.5" },
        },
      ],
    });
  });

  it("keeps only the reported fields the client sent", async () => {
    const value = await read(agent({ authorReported: { model: "Claude Opus 5.5" } }));
    expect(value.kind === "thread" && value.messages[0]?.authorReported).toEqual({
      model: "Claude Opus 5.5",
    });
  });

  it("leaves the report out when the server sends none, or reports nothing", async () => {
    for (const message of [agent({}), agent({ authorReported: {} })]) {
      const value = await read(message);
      const kept = value.kind === "thread" ? value.messages[0] : undefined;
      expect(kept).toBeDefined();
      expect(kept).not.toHaveProperty("authorReported");
    }
  });
});

describe("the account's unread state", () => {
  const signal = new AbortController().signal;
  const listed = (...threads: unknown[]) => ({
    ok: true,
    groups: [
      {
        id: "channel-1",
        name: "Trip",
        slug: "trip",
        kind: "group",
        threadCount: threads.length,
        threads,
      },
    ],
  });
  const listedThread = (id: string, unreadCount: unknown) => ({
    id,
    title: "",
    messageCount: 3,
    unreadCount,
    updatedAtMs: 1,
  });
  function serveOps(name: string, result: unknown) {
    const server = testServer();
    server.on("POST", `/sync/ws-a/ops/${name}`, answered(result));
    return {
      server,
      client: createServerClient({
        origin: server.origin,
        token: "tok",
        fetch: server.fetch,
        signal,
      }),
    };
  }

  it("keeps each chat's unread messages across its threads", async () => {
    const { client } = serveOps(
      "groupsFull",
      listed(listedThread("thread-1", 2), listedThread("thread-2", 0), listedThread("thread-3", 1)),
    );
    expect((await readChats(client, "ws-a", signal)).value).toEqual([
      {
        id: "channel-1",
        name: "Trip",
        kind: "group",
        threadIds: ["thread-1", "thread-2", "thread-3"],
        unreadCount: 3,
        unreadThreadIds: ["thread-1", "thread-3"],
        unreadByThread: { "thread-1": 2, "thread-3": 1 },
        messagesByThread: { "thread-1": 3, "thread-3": 3 },
      },
    ]);
  });

  it("fails the whole chat list when a thread's unread count doesn't check", async () => {
    for (const unreadCount of [undefined, -1, 1.5, "2", null]) {
      const { client } = serveOps(
        "groupsFull",
        listed(listedThread("thread-1", 0), listedThread("thread-2", unreadCount)),
      );
      await expect(readChats(client, "ws-a", signal), String(unreadCount)).rejects.toMatchObject({
        problem: "invalid",
      });
    }
  });

  it("marks a thread read with exactly its ID and the message's, and takes a missing thread as done", async () => {
    const { server, client } = serveOps("markRead", { ok: true });
    await markThreadRead(client, "ws-a", "thread-1", "message-2", signal);
    expect(server.calls.map((call) => call.body)).toEqual([
      { threadId: "thread-1", messageId: "message-2" },
    ]);
    const missing = serveOps("markRead", {
      ok: false,
      reason: "chat thread not found: thread-1",
      refusal: "missing",
    });
    await expect(
      markThreadRead(missing.client, "ws-a", "thread-1", "message-2", signal),
    ).resolves.toBeUndefined();
    const failed = serveOps("markRead", { ok: false, reason: "failed to mark read: thread-1" });
    await expect(
      markThreadRead(failed.client, "ws-a", "thread-1", "message-2", signal),
    ).rejects.toMatchObject({ problem: "invalid" });
  });
});

describe("a stream's lanes", () => {
  const signal = new AbortController().signal;
  function serve(result: unknown) {
    const server = testServer();
    server.on("POST", "/sync/ws-a/ops/chatContext", answered(result));
    const client = createServerClient({
      origin: server.origin,
      token: "tok",
      fetch: server.fetch,
      signal,
    });
    return { server, client };
  }
  const context = (conversation: Record<string, unknown>) => ({
    ok: true,
    conversation: {
      kind: "stream",
      groupId: "channel-1",
      groupKind: "group",
      canPost: true,
      canSend: false,
      ...conversation,
    },
    mentions: [],
    // The lanes read ignores wakes; the server sends them named.
    wakes: [
      {
        wakeId: `wake-${"0".repeat(32)}`,
        messageId: "message-1",
        threadId: "thread-1",
        generation: 1,
        state: "waiting",
        winnerLabel: null,
        agentName: "Claude",
        canRetry: false,
      },
    ],
    wakeCursor: "4",
  });

  it("takes a hidden or missing chat as missing, and rejects another stream's answer", async () => {
    const missing = serve({ ok: false, refusal: "missing", reason: "chat not found" });
    await expect(readStreamLanes(missing.client, "ws-a", "channel-1", signal)).resolves.toEqual({
      value: { kind: "missing" },
      cursor: "0.1.1",
    });
    for (const wrong of [{ groupId: "channel-2" }, { canSend: "yes" }, { kind: "thread" }]) {
      const { client } = serve(context(wrong));
      await expect(readStreamLanes(client, "ws-a", "channel-1", signal)).rejects.toMatchObject({
        problem: "invalid",
      });
    }
  });
});

describe("a joined workspace's cursor", () => {
  it("preserves per-Group channelWireId, type, and access from groupsFull", async () => {
    const server = testServer();
    server.on(
      "POST",
      "/sync/ws-a/ops/groupsFull",
      answered({
        ok: true,
        groups: [
          {
            id: "channel-1",
            channelWireId: "wire-team",
            name: "Team",
            kind: "group",
            type: "both",
            access: "read-write",
            threads: [],
          },
          {
            id: "channel-2",
            channelWireId: "wire-news",
            name: "News",
            kind: "group",
            type: "chat",
            access: "read-only",
            threads: [],
          },
          {
            id: "channel-3",
            name: "No wire",
            kind: "group",
            type: "invalid",
            access: "unknown",
            threads: [],
          },
        ],
      }),
    );
    const client = createServerClient({
      origin: server.origin,
      token: "tok",
      fetch: server.fetch,
      signal: new AbortController().signal,
    });
    const read = await readChats(client, "ws-a", new AbortController().signal);
    expect(read.value).toEqual([
      expect.objectContaining({
        id: "channel-1",
        channelWireId: "wire-team",
        type: "both",
        access: "read-write",
      }),
      expect.objectContaining({
        id: "channel-2",
        channelWireId: "wire-news",
        type: "chat",
        access: "read-only",
      }),
      expect.not.objectContaining({
        channelWireId: expect.anything(),
        type: expect.anything(),
        access: expect.anything(),
      }),
    ]);
  });

  it("reads fileChats with optional Member access and parses thread access on readThread", async () => {
    const server = testServer();
    server.on(
      "POST",
      "/sync/ws-a/ops/fileChats",
      answered({
        ok: true,
        path: "docs/plan.md",
        fileObjectId: "obj-plan",
        access: "read-write",
        threads: [{ id: "thread-1", title: "Plan", createdAtMs: 10, updatedAtMs: 20 }],
      }),
      answered({ ok: true, path: "docs/missing.md", fileObjectId: null, threads: [] }),
    );
    server.on(
      "POST",
      "/sync/ws-a/ops/chat",
      answered({
        ok: true,
        thread: { id: "thread-1", title: "Plan", access: "read-write" },
        messages: [raw({ id: "msg-1", threadId: "thread-1" })],
      }),
    );
    const client = createServerClient({
      origin: server.origin,
      token: "tok",
      fetch: server.fetch,
      signal: new AbortController().signal,
    });
    const signal = new AbortController().signal;
    expect(await readFileChats(client, "ws-a", "docs/plan.md", signal)).toEqual({
      value: {
        fileObjectId: "obj-plan",
        access: "read-write",
        threads: [{ id: "thread-1", title: "Plan", updatedAtMs: 20 }],
      },
      cursor: "0.1.1",
    });
    expect(await readFileChats(client, "ws-a", "docs/missing.md", signal)).toEqual({
      value: { fileObjectId: null, threads: [] },
      cursor: "0.1.1",
    });
    expect((await readThread(client, "ws-a", "thread-1", signal)).value).toMatchObject({
      kind: "thread",
      id: "thread-1",
      access: "read-write",
    });
  });
});
