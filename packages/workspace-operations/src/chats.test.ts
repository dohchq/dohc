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
