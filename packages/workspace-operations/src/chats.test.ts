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
  it("lists each comment's passage and whether a ✅ on its latest message resolves it", async () => {
    const store = new MemoryChatStore();
    const linkedFile = { objectId: "object-a", linkedAtMs: 1 };
    const agent = { authorId: "agent-1", kind: "agent" as const, displayName: "Claude" };
    const sam = { authorId: "user-sam", kind: "human" as const, displayName: "Sam" };
    // Resolved by the agent's ✅ on the latest message.
    const done = Object.assign(store.addThread({ id: "thread-done", linkedFile }), {
      quote: "leave at 5",
    });
    store.addMessage({ id: "done-1", threadId: done.id, body: "> leave at 5\n\nToo early?" });
    store.addReaction(store.addMessage({ id: "done-2", threadId: done.id }), "✅", agent);
    // A reply after the ✅ opens it again; a 👍 resolves nothing.
    const reopened = store.addThread({ id: "thread-reopened", linkedFile });
    store.addReaction(store.addMessage({ id: "reopened-1", threadId: reopened.id }), "✅", sam);
    store.addReaction(store.addMessage({ id: "reopened-2", threadId: reopened.id }), "👍", sam);
    const host = memoryHost(store, { files: { "notes/a.md": "object-a" } });

    const listed = await listFileChats(host, "notes/a.md", "darwin");

    expect(listed.ok && listed.threads).toEqual([
      expect.objectContaining({ id: "thread-done", quote: "leave at 5", resolved: true }),
      expect.not.objectContaining({ quote: expect.anything() }),
    ]);
    expect(listed.ok && listed.threads[1]).toMatchObject({
      id: "thread-reopened",
      resolved: false,
    });
  });
});

describe("chat", () => {
  it("gives every message of a thread too long to show as one document", async () => {
    const store = new MemoryChatStore();
    store.addThread({ id: "thread-long" });
    store.addMessage({ id: "message-1", threadId: "thread-long", body: "The first" });
    store.addMessage({ id: "message-2", threadId: "thread-long", body: "The last" });
    const host = memoryHost(store);
    store.failing.set("getThreadProjection", new Error("projection-exceeds-inband-limit"));

    const read = await readChat(host, { threadId: "thread-long" });
    if (!read.ok || !("thread" in read)) throw new Error("expected a thread");
    expect(read.messages.map((message) => message.body)).toEqual(["The first", "The last"]);
    expect(read.projection).toEqual({
      path: ".dohc/chats/thread-long.md",
      readOnly: true,
      text: "This conversation is too long to show as one document. Read `messages` instead.",
    });

    // Any other refusal still fails the read.
    store.failing.set("getThreadProjection", new Error("thread-not-found"));
    expect(await readChat(host, { threadId: "thread-long" })).toMatchObject({ ok: false });
  });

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

  it("reads one thread by its id where the host can, and the same thread as the list gives", async () => {
    const build = () => {
      const store = new MemoryChatStore();
      store.addThread({
        id: "thread-file",
        linkedFile: { objectId: "object-a", linkedAtMs: 1, pathHint: "notes/a.md" },
      });
      store.addMessage({ id: "message-1", threadId: "thread-file" });
      return store;
    };
    const files = { "notes/a.md": "object-a" };
    const store = build();
    const host = memoryHost(store, { files, exact: true });
    expect(await readChat(host, { threadId: "thread-file" })).toEqual(
      await readChat(memoryHost(build(), { files }), { threadId: "thread-file" }),
    );
    expect(store.log).not.toContain("listThreads");
    expect(await readChat(host, { threadId: "thread-gone" })).toEqual({
      ok: false,
      reason: "chat thread not found: thread-gone",
    });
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

  // Each target as a host with no exact reads answers it, through the lists.
  async function throughLists(target: string) {
    return await showChat(memoryHost(branchStore(), { writable: false }), { target, peek: true });
  }

  it.each(["th_plan", "thread-plan", "msg_2", "message-2", "th_note", "msg_note-1"])(
    "reads %s alone where the host reads by id, and shows what the lists show",
    async (target) => {
      const withFile = () => {
        const store = branchStore();
        store.addThread({ id: "thread-note", linkedFile: { objectId: "object-a", linkedAtMs: 1 } });
        store.addMessage({ id: "message-note-1", threadId: "thread-note" });
        store.addThread({ id: "thread-other", channelId: "channel-trip" });
        store.addMessage({ id: "message-other-1", threadId: "thread-other" });
        return store;
      };
      const store = withFile();
      const shown = await showChat(memoryHost(store, { writable: false, exact: true }), {
        target,
        peek: true,
      });
      expect(shown).toEqual(
        await showChat(memoryHost(withFile(), { writable: false }), { target, peek: true }),
      );
      expect(store.log).not.toContain("listThreads");
      expect(store.log).not.toContain("listChannelThreads");
      expect(store.log.filter((call) => call === "listMessages")).toHaveLength(1);
    },
  );

  it("still reads the lists for a prefix, a missing id and an id two things share", async () => {
    const store = branchStore();
    const host = memoryHost(store, { writable: false, exact: true });
    const prefix = await showChat(host, { target: "th_pl", peek: true });
    expect(prefix).toEqual(await throughLists("th_pl"));
    expect(store.log).toContain("listThreads");
    await expect(showChat(host, { target: "th_nothing", peek: true })).rejects.toThrow(
      "dohc: no such thread or message: th_nothing",
    );
    await expect(showChat(host, { target: "msg_", peek: true })).rejects.toThrow(
      "dohc: ambiguous thread or message prefix 'msg_'",
    );
    // A thread and a message under one id: neither wins.
    store.addMessage({ id: "thread-plan", threadId: "thread-plan" });
    const shared = "dohc: ambiguous thread or message prefix 'thread-plan': th_plan, thread-plan";
    await expect(showChat(host, { target: "thread-plan", peek: true })).rejects.toThrow(shared);
    // Nor does the one whose read by id happened to answer when the other's failed.
    store.failing.set("getThread", new Error("timed out"));
    await expect(showChat(host, { target: "thread-plan", peek: true })).rejects.toThrow(shared);
  });

  it("reads a thread's decisions once to show it", async () => {
    const store = branchStore();
    await showChat(memoryHost(store, { writable: false, exact: true }), {
      target: "th_plan",
      peek: true,
    });
    expect(store.log.filter((call) => call === "listThreadDecisions")).toHaveLength(1);
  });

  it("shows the group an id names before any thread, and reads no thread by id", async () => {
    const store = branchStore();
    store.addThread({ id: "ch_trip", channelId: "channel-trip" });
    const shown = await showChat(memoryHost(store, { writable: false, exact: true }), {
      target: "ch_trip",
      peek: true,
    });
    expect(shown).toHaveProperty("stream.group.id", "ch_trip");
    expect(store.log).not.toContain("getThread");
  });

  it("never reads by id on a host that hides threads from its lists", async () => {
    const store = branchStore();
    const host = memoryHost(store, { writable: false });
    await showChat(host, { target: "th_plan", peek: true });
    await showChat(host, { target: "msg_2", peek: true });
    await readChat(host, { threadId: "thread-plan" });
    expect(store.log).not.toContain("getThread");
    expect(store.log).not.toContain("getMessage");
  });
});
