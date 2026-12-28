import { describe, expect, it, vi } from "vitest";
import { listFileChats, listGroups, readChat, showChat } from "./chats";
import { MemoryChatStore, memoryHost, WORKSPACE_ID } from "./testing/memoryChatStore";

function tripStore() {
  const store = new MemoryChatStore();
  const trip = store.addChannel({ id: "channel-trip", name: "Trip", purpose: "Plan the trip" });
  return { store, trip };
}

describe("General", () => {
  it("is created by a groups list in a writable workspace and reported before any later read", async () => {
    const { store } = tripStore();
    const host = memoryHost(store);
    await listGroups(host);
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
    await listGroups(host);
    expect(host.provisions).toHaveLength(1);
  });

  it("is not created by a groups list in a read-only workspace", async () => {
    const { store } = tripStore();
    const host = memoryHost(store, { writable: false });
    await listGroups(host);
    expect(store.log).not.toContain("ensureGeneralChannel");
    expect(host.provisions).toEqual([]);
    expect(store.channels.map((channel) => channel.slug)).toEqual(["trip"]);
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

it("says which chats on a shared file only the owner reads, in the list and in the chat", async () => {
  const store = new MemoryChatStore();
  for (const id of ["thread-mine", "thread-ours"])
    store.addMessage({
      id: `${id}-1`,
      threadId: store.addThread({ id, linkedFile: { objectId: "object-a", linkedAtMs: 1 } }).id,
    });
  const ownerOnlyThreads = vi.fn(async (objectId: string) =>
    objectId === "object-a" ? new Set(["thread-mine"]) : undefined,
  );
  const host = {
    ...memoryHost(store, { files: { "notes/a.md": "object-a" } }),
    ownerOnlyThreads,
  };
  const listed = await listFileChats(host, "notes/a.md", "darwin");
  expect(listed.ok && listed.threads.map((thread) => [thread.id, thread.ownerOnly])).toEqual([
    ["thread-mine", true],
    ["thread-ours", undefined],
  ]);
  // One ask for the file, not one for each thread.
  expect(ownerOnlyThreads).toHaveBeenCalledOnce();
  for (const [threadId, ownerOnly] of [
    ["thread-mine", true],
    ["thread-ours", undefined],
  ] as const) {
    const read = await readChat(host, { threadId });
    expect(read.ok && "thread" in read && read.thread.ownerOnly, threadId).toBe(ownerOnly);
    const shown = await showChat(host, { target: threadId, peek: true });
    expect("thread" in shown && shown.thread.thread.ownerOnly, threadId).toBe(ownerOnly);
  }
});

describe("chat", () => {
  it("identifies only the poll's own whole-file attachments on the phone and preserves the CLI shape", async () => {
    const { store, trip } = tripStore();
    const { id: threadId } = store.addThread({
      id: "thread-chat",
      channelId: trip.id,
      lane: "chat",
    });
    const messageId = "message-poll";
    const file = { objectId: "object-a", pathHint: "A.png" };
    const source = { threadId, messageId, targetKind: "file" as const, createdAtMs: 1 };
    const image = { ...source, ...file };
    const page = { objectId: "object-page", pathHint: "Brief.md" };
    store.addMessage({
      id: messageId,
      threadId,
      attachments: [
        { ...image, attachmentId: "a" },
        { ...image, attachmentId: "b", threadId: "thread-other" },
        { ...image, attachmentId: "c", messageId: "message-other" },
        { ...image, attachmentId: "d", headingAnchor: "title" },
        { ...image, attachmentId: "e", headingAnchor: "" },
        { ...source, attachmentId: "f" },
        { ...source, ...page, attachmentId: "g" },
      ],
    });
    store.addDecision(threadId, { messageId, state: "open", options: ["A", "B"] });
    const host = memoryHost(store);
    const cli = await readChat(host, { threadId });
    const others = [file, file, file, file, {}, page];
    expect(cli.ok && "thread" in cli && cli.messages[0]!.attachments).toEqual([file, ...others]);
    const phone = await readChat(host, { threadId }, "phone");
    expect(phone.ok && "thread" in phone && phone.messages[0]!.attachments).toEqual([
      { ...file, attachmentId: "a" },
      ...others,
    ]);
  });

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
});

describe("show", () => {
  it("points to the reply that settled a choice even when a newer reply names the same option", async () => {
    const store = twoMessageStore();
    store.addMessage({
      id: "message-winner",
      threadId: "thread-plan",
      body: "A\n\nKeep the new photos.",
    });
    store.addMessage({
      id: "message-later",
      threadId: "thread-plan",
      body: "A\n\nUse the old photos.",
    });
    store.addDecision("thread-plan", {
      messageId: "message-1",
      state: "resolved",
      options: ["A", "B"],
      chosenOption: "A",
      resolvedByMessageId: "message-winner",
    });
    const shown = await showChat(memoryHost(store), { target: "th_plan", peek: true });
    if (!("thread" in shown)) throw new Error("expected a thread");
    expect(shown.thread.messages[0]).toMatchObject({
      decisionChosenOption: "A",
      resolvedByMessageId: "msg_winner",
    });
  });

  function twoMessageStore() {
    const { store } = tripStore();
    const thread = store.addThread({ id: "thread-plan", title: "Plan", channelId: "channel-trip" });
    store.addMessage({ id: "message-1", threadId: thread.id });
    store.addMessage({ id: "message-2", threadId: thread.id });
    return store;
  }

  it("refuses a target that names no thread or message, or several", async () => {
    const store = twoMessageStore();
    const host = memoryHost(store, { writable: false });
    await expect(showChat(host, { target: "th_nothing", peek: true })).rejects.toThrow(
      "dohc: no such thread or message: th_nothing",
    );
    await expect(showChat(host, { target: "msg_", peek: true })).rejects.toThrow(
      "dohc: ambiguous thread or message prefix 'msg_'",
    );
  });

  it("never reads by id on a host that hides threads from its lists", async () => {
    const store = twoMessageStore();
    const host = memoryHost(store, { writable: false });
    await showChat(host, { target: "th_plan", peek: true });
    await showChat(host, { target: "msg_2", peek: true });
    await readChat(host, { threadId: "thread-plan" });
    expect(store.log).not.toContain("getThread");
    expect(store.log).not.toContain("getMessage");
  });
});
