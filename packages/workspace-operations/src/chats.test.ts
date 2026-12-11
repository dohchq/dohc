import { describe, expect, it } from "vitest";
import {
  listFileChats,
  listGroups,
  listGroupsWithThreads,
  listGroupThreads,
  readChat,
  showChat,
  type ChatsHost,
} from "./chats";
import { MemoryChatStore, memoryHost, WORKSPACE_ID } from "./testing/memoryChatStore";

function tripStore() {
  const store = new MemoryChatStore();
  const trip = store.addChannel({ id: "channel-trip", name: "Trip", purpose: "Plan the trip" });
  return { store, trip };
}

const provisioning: Array<[string, (host: ChatsHost) => Promise<unknown>]> = [
  ["groups", (host) => listGroups(host)],
  ["groupsFull", (host) => listGroupsWithThreads(host)],
  ["threads", (host) => listGroupThreads(host, { group: "trip", reader: null })],
  ["show", (host) => showChat(host, { target: "trip", peek: true })],
];

describe("General", () => {
  it.each(provisioning)(
    "%s creates it in a writable workspace and reports it before any later read",
    async (_verb, run) => {
      const { store } = tripStore();
      const host = memoryHost(store);
      await run(host);
      expect(host.provisions).toEqual([
        {
          workspaceId: WORKSPACE_ID,
          added: [expect.objectContaining({ id: "channel-general", slug: "general" })],
        },
      ]);
      expect(store.log.slice(0, 4)).toEqual([
        "listChannels",
        "ensureGeneralChannel",
        "listChannels",
        "provisioned",
      ]);
      await run(host);
      expect(host.provisions).toHaveLength(1);
    },
  );

  it.each(provisioning)("%s leaves a read-only workspace without it", async (_verb, run) => {
    const { store } = tripStore();
    const host = memoryHost(store, { writable: false });
    await run(host);
    expect(store.log).not.toContain("ensureGeneralChannel");
    expect(host.provisions).toEqual([]);
    expect(store.channels.map((channel) => channel.slug)).toEqual(["trip"]);
  });

  it("is never created by chat or fileChats", async () => {
    const { store } = tripStore();
    store.addThread({ id: "thread-a", channelId: "channel-trip" });
    const host = memoryHost(store, { files: { "notes/a.md": "object-a" } });
    await readChat(host, { group: "trip" });
    await readChat(host, { threadId: "thread-a" });
    await listFileChats(host, "notes/a.md", "darwin");
    expect(store.log).not.toContain("ensureGeneralChannel");
    expect(host.provisions).toEqual([]);
  });
});

describe("group lists", () => {
  it("refuses a group name that matches none or several", async () => {
    const { store } = tripStore();
    store.addChannel({ id: "channel-trap", name: "Trap" });
    const host = memoryHost(store, { writable: false });
    await expect(listGroupThreads(host, { group: "ch_tr", reader: null })).rejects.toThrow(
      "dohc: ambiguous group prefix 'ch_tr': ch_trip, ch_trap",
    );
    await expect(listGroupThreads(host, { group: "nowhere", reader: null })).rejects.toThrow(
      "dohc: No Group matches nowhere. Run dohc chat groups to list them.",
    );
  });
});

describe("fileChats", () => {
  it("refuses a path under the platform's rules and words a failure", async () => {
    const store = new MemoryChatStore();
    const host = memoryHost(store, { files: { "a:b.md": "object-ab" } });
    expect(await listFileChats(host, "../escape.md", "darwin")).toEqual({
      ok: false,
      reason: "path rejected (traversal): ../escape.md",
    });
    expect(await listFileChats(host, "a:b.md", "win32")).toEqual({
      ok: false,
      reason: "path rejected (unsupported-name): a:b.md",
    });
    expect((await listFileChats(host, "a:b.md", "darwin")).ok).toBe(true);
    store.failing.set("listThreadsForFile", "not an error");
    expect(await listFileChats(host, "a:b.md", "darwin")).toEqual({
      ok: false,
      reason: "failed to list chats for: a:b.md",
    });
  });
});

describe("chat", () => {
  it("reads a thread with its decisions, dispatch state and projection under engine ids", async () => {
    const store = new MemoryChatStore();
    const thread = store.addThread({
      id: "thread-file",
      title: "Brief",
      linkedFile: { objectId: "object-a", linkedAtMs: 1 },
    });
    store.addMessage({
      id: "message-1",
      threadId: thread.id,
      body: "Which day?",
      authorOwnerDisplayName: "Sam Lee",
      authorUserId: "user-sam",
    });
    store.addMessage({
      id: "message-2",
      threadId: thread.id,
      parentMessageId: "message-1",
      author: { kind: "agent", displayName: "Nova" },
      deletedAtMs: 7,
    });
    store.addDecision(thread.id, {
      messageId: "message-1",
      state: "open",
      options: ["Fri", "Sat"],
    });
    const dispatch = { paused: "budget" as const, lastRun: null };
    const host = memoryHost(store, { files: { "notes/a.md": "object-a" }, dispatch });
    const read = await readChat(host, { threadId: thread.id });
    if (!read.ok || !("thread" in read)) throw new Error("expected a thread");
    expect(read.dispatch).toEqual(dispatch);
    expect(read.projection).toEqual({
      path: "notes/a.md",
      readOnly: true,
      text: "The text of thread-file",
    });
    expect(store.projections.at(-1)?.linkedFileAccess).toEqual({
      kind: "allowed",
      path: "notes/a.md",
    });
    expect(read.messages).toEqual([
      expect.objectContaining({
        id: "message-1",
        authorKind: "human",
        authorOwnerDisplayName: "Sam Lee",
        authorUserId: "user-sam",
        needsDecision: true,
        decisionState: "open",
        options: ["Fri", "Sat"],
      }),
      expect.objectContaining({
        id: "message-2",
        parentMessageId: "message-1",
        authorKind: "agent",
        needsDecision: false,
        deletedAtMs: 7,
      }),
    ]);
    expect(read.messages[1]).not.toHaveProperty("authorUserId");
    expect(read.messages[0]).not.toHaveProperty("deletedAtMs");
  });
});

function streamStore() {
  const { store } = tripStore();
  const post = store.addThread({ id: "thread-post", channelId: "channel-trip", lane: "posts" });
  const chat = store.addThread({ id: "thread-chat", channelId: "channel-trip", lane: "chat" });
  store.addMessage({ id: "message-a", threadId: chat.id, createdAtMs: 10 });
  store.addMessage({ id: "message-p", threadId: post.id, createdAtMs: 20 });
  store.addMessage({ id: "message-b", threadId: chat.id, createdAtMs: 20 });
  store.addMessage({
    id: "message-reply",
    threadId: post.id,
    createdAtMs: 25,
    author: { kind: "agent", displayName: "Nova" },
  });
  store.addMessage({ id: "message-c", threadId: chat.id, createdAtMs: 30 });
  return store;
}

describe("group streams", () => {
  it("pages show's stream in order under CLI handles, marking nothing read", async () => {
    const store = streamStore();
    const host = memoryHost(store, { writable: false });
    const first = await showChat(host, { target: "#trip", peek: false, limit: 2 });
    if (!("stream" in first)) throw new Error("expected a stream");
    expect(first).not.toHaveProperty("read");
    expect(first.stream.group).toEqual({
      id: "ch_trip",
      name: "Trip",
      slug: "trip",
      kind: "group",
      purpose: "Plan the trip",
    });
    expect(first.stream.items.map((item) => item.position)).toEqual([
      { createdAtMs: 20, lane: "chat", id: "msg_b" },
      { createdAtMs: 30, lane: "chat", id: "msg_c" },
    ]);
    expect(first.stream.nextBefore).toEqual({ createdAtMs: 20, lane: "chat", id: "msg_b" });
    const second = await showChat(host, {
      target: "trip",
      peek: false,
      limit: 2,
      before: first.stream.nextBefore!,
    });
    if (!("stream" in second)) throw new Error("expected a stream");
    expect(
      second.stream.items.map((item) => [item.position.lane, item.position.id, item.threadId]),
    ).toEqual([
      ["chat", "msg_a", "th_chat"],
      ["posts", "th_post", "th_post"],
    ]);
    expect(second.stream.items[1]?.post).toMatchObject({ replyCount: 1, lastReplyAtMs: 25 });
    expect(second.stream.items[1]?.message).toMatchObject({
      id: "msg_p",
      author: { kind: "human", displayName: "Sam" },
    });
    expect(second.stream.nextBefore).toBeNull();
  });
});

describe("show", () => {
  function branchStore() {
    const { store } = tripStore();
    const thread = store.addThread({ id: "thread-plan", title: "Plan", channelId: "channel-trip" });
    store.addMessage({ id: "message-1", threadId: thread.id, createdAtMs: 100 });
    store.addMessage({
      id: "message-2",
      threadId: thread.id,
      createdAtMs: 110,
      parentMessageId: "message-1",
    });
    store.addMessage({
      id: "message-3",
      threadId: thread.id,
      createdAtMs: 120,
      parentMessageId: "message-2",
      author: { kind: "agent", displayName: "Nova" },
    });
    store.addMessage({
      id: "message-4",
      threadId: thread.id,
      createdAtMs: 130,
      parentMessageId: "message-1",
    });
    store.addDecision(thread.id, { messageId: "message-4", state: "open" });
    return store;
  }

  it("refuses a target that names no thread or message, or several", async () => {
    const store = branchStore();
    const host = memoryHost(store, { writable: false });
    await expect(showChat(host, { target: "th_nothing", peek: true })).rejects.toThrow(
      "dohc: no such thread or message: th_nothing",
    );
    await expect(showChat(host, { target: "msg_", peek: true })).rejects.toThrow(
      "dohc: ambiguous thread or message prefix 'msg_'",
    );
  });
});

describe("failure detail", () => {
  const engineFailure = new Error(
    "The engine could not open /srv/dohc/copies/trip/.dohc/engine/engine.db.",
  );

  it("answers an engine failure with the operation's own reason for a host that reports operations only", async () => {
    const { store, trip } = tripStore();
    store.addThread({ id: "thread-a", channelId: trip.id });
    const host = memoryHost(store, {
      writable: false,
      errorDetail: "operation-only",
      files: { "notes/a.md": "object-a" },
    });
    for (const method of [
      "listChannelThreads",
      "listThreadsForFile",
      "listGroupStream",
      "listMessages",
    ] as const) {
      store.failing.set(method, engineFailure);
    }
    expect(await listGroupsWithThreads(host)).toEqual({
      ok: false,
      reason: "failed to list groups",
    });
    expect(await listFileChats(host, "notes/a.md", "darwin")).toEqual({
      ok: false,
      reason: "failed to list chats for: notes/a.md",
    });
    expect(await readChat(host, { group: "trip" })).toEqual({
      ok: false,
      reason: "failed to read group: trip",
    });
    expect(await readChat(host, { threadId: "thread-a" })).toEqual({
      ok: false,
      reason: "failed to read chat: thread-a",
    });
  });
});
