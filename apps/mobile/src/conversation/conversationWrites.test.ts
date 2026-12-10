import { describe, expect, it, vi } from "vitest";
import type { FieldChange } from "../../modules/chat-composer";
import type { AccountState, SignIn } from "../server/account";
import type { ChatWrite } from "../server/chatWrites";
import { createServerClient } from "../server/client";
import { createOutbox, OutboxError, type Outbox, type OutboxState } from "../server/outbox";
import { phoneWrites } from "../server/phoneWrites";
import { keptDisk } from "../server/testKeptDisk";
import { deferred, testServer, type Answer } from "../server/testServer";
import {
  blockedBy,
  chatWrite,
  clearSent,
  clearStatus,
  closePost,
  createConversationWrites,
  createWriteScope,
  fieldChanged,
  groupForStream,
  joinedGroupLanes,
  replyParentGone,
  replyWrite,
  threadReplyTarget,
  writableJoinedThread,
  type Draft,
  type WriteActivation,
  type WriteOutbox,
} from "./conversationWrites";

/** A report from the native field: an edit at `revision`, with the caret at the text's end, unless `fields` say more. */
const fieldReport = (
  text: string,
  revision: number,
  sequence: number,
  fields: Partial<FieldChange> = {},
): FieldChange => ({
  text,
  revision,
  sequence,
  selectionStart: text.length,
  selectionEnd: text.length,
  cleared: 0,
  refused: 0,
  ...fields,
});

type Server = ReturnType<typeof testServer>;
type Disk = ReturnType<typeof keptDisk>;

// A thread opened from a Notice's Reply chooses the message the Notice named. If that message is gone by the time the
// thread's read answers, the reply must never go to the thread's top instead.
describe("where a thread's composer replies", () => {
  const shown = [{ id: "m1" }, { id: "m2" }];

  it("replies under a chosen message the read shows, and at the top with none chosen", () => {
    expect(threadReplyTarget("t1", "m2", shown)).toEqual({
      kind: "thread",
      threadId: "t1",
      parentMessageId: "m2",
    });
    expect(threadReplyTarget("t1", null, shown)).toEqual({
      kind: "thread",
      threadId: "t1",
      parentMessageId: null,
    });
  });
});

const ORIGIN = "https://dohc.example.com";
const ops = (result: unknown): Answer => ({
  status: 200,
  body: { ok: true, result, cursor: "0.1.1" },
});
const SAVED = ops({ ok: true, state: "saved", threadId: "thread-s" });
const send = (body: string): ChatWrite => ({
  operation: "send",
  args: { streamId: "group-1", body },
});
const requests = (server: Server, operation: string) =>
  server.calls
    .filter((call) => call.path === `/sync/ws-1/ops/${operation}`)
    .map((call) => call.body);

const READY: OutboxState = {
  status: "ready",
  records: [],
  unreadable: [],
  deletion: "none",
  unconfirmed: [],
};

/** An outbox that records what it was asked, and answers as each test says. */
function fakeOutbox(state: OutboxState = READY, enqueue?: WriteOutbox["enqueue"]) {
  const asked: string[] = [];
  const outbox: WriteOutbox = {
    state: () => state,
    subscribe: () => () => undefined,
    enqueue: (input) => {
      asked.push("enqueue");
      return enqueue ? enqueue(input) : Promise.reject(new Error("unexpected"));
    },
    retryEnqueue: () => {
      asked.push("retryEnqueue");
      return Promise.reject(new OutboxError("invalid"));
    },
    discard: () => {
      asked.push("discard");
      return Promise.resolve();
    },
    wake: () => {
      asked.push("wake");
    },
  };
  return { outbox, asked };
}

/** The phone's sign-in, as the account gives it, for the real outbox. */
function fakeAccount() {
  let state: AccountState = { status: "loading" };
  const listeners = new Set<() => void>();
  return {
    state: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    signIn(server: Server): SignIn {
      const signIn: SignIn = {
        origin: server.origin,
        userId: "u-1",
        email: "u-1@example.com",
        isCurrent: () => true,
        accountName: async () => "Ice",
        client: createServerClient({
          origin: server.origin,
          token: "tok-1",
          fetch: server.fetch,
          signal: new AbortController().signal,
          onSignedOut: () => undefined,
        }),
      };
      state = { status: "signed-in", signIn };
      for (const listener of listeners) listener();
      return signIn;
    },
  };
}

/** The real outbox over `disk`, signed in to `server`, with retry waits that never end on their own. */
function launch(disk: Disk, server: Server): Outbox {
  const outbox = createOutbox({
    store: disk.launch(),
    sleep: (_ms, signal) =>
      new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("cut")))),
  });
  const account = fakeAccount();
  outbox.follow(account);
  account.signIn(server);
  return outbox;
}

const ready = (outbox: Outbox) => vi.waitFor(() => expect(outbox.state().status).toBe("ready"));

describe("the phone writes gate", () => {
  it("reaches no outbox call while off", async () => {
    const { outbox, asked } = fakeOutbox(READY, () => Promise.reject(new Error("never")));
    const writes = createConversationWrites({
      outbox,
      enabled: phoneWrites,
      isCurrent: () => true,
    });
    expect(await writes.submit("ws-1", send("Hi"))).toEqual({ kind: "blocked" });
    expect(await writes.retry("op-1")).toEqual({ kind: "blocked" });
    expect(await writes.discard({ kind: "record", operationId: "op-1" })).toEqual({
      kind: "blocked",
    });
    expect(asked).toEqual([]);
  });
});

describe("blockedBy", () => {
  it("holds every write while a Sign out's delete has failed, whatever the read says", () => {
    expect(blockedBy({ ...READY, deletion: "failed" }, true)).toBe("deleting");
  });
});

describe("a stream's writes", () => {
  it("send to the chat and post to the Group, by the engine channel", () => {
    expect(chatWrite({ kind: "send", streamId: "ch-1" }, "Hi")).toEqual({
      operation: "send",
      args: { streamId: "ch-1", body: "Hi" },
    });
    expect(chatWrite({ kind: "post", groupId: "ch-1" }, "Body", "  Plan  ")).toEqual({
      operation: "post",
      args: { groupId: "ch-1", body: "Body", title: "Plan" },
    });
    expect(chatWrite({ kind: "post", groupId: "ch-1" }, "Body", "   ")).toEqual({
      operation: "post",
      args: { groupId: "ch-1", body: "Body" },
    });
  });
});

describe("submit", () => {
  it("keeps the write in the outbox, and says so only once it is durable", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", "/sync/ws-1/ops/send", SAVED);
    const outbox = launch(disk, server);
    await ready(outbox);
    const release = disk.holdCommits();
    const writes = createConversationWrites({ outbox, enabled: true, isCurrent: () => true });
    let outcome: unknown = null;
    const pending = writes.submit("ws-1", send("Hello")).then((value) => {
      outcome = value;
    });
    await new Promise((resolve) => setImmediate(resolve));
    // The composer keeps its text until the record would survive a crash.
    expect(outcome).toBeNull();
    release();
    await pending;
    expect(outcome).toEqual({ kind: "kept" });
    await vi.waitFor(() => expect(requests(server, "send")).toHaveLength(1));
    expect(requests(server, "send")[0]).toMatchObject({ streamId: "group-1", body: "Hello" });
  });

  it("keeps the text when the outbox kept nothing", async () => {
    const disk = keptDisk();
    const outbox = launch(disk, testServer());
    await ready(outbox);
    disk.failWrites = /./;
    const writes = createConversationWrites({ outbox, enabled: true, isCurrent: () => true });
    expect(await writes.submit("ws-1", send("Lost"))).toEqual({ kind: "not-kept" });
    expect(outbox.state().records).toEqual([]);
  });

  it("does nothing with an answer for an account or workspace no longer shown", async () => {
    const answer = deferred<Awaited<ReturnType<WriteOutbox["enqueue"]>>>();
    const { outbox } = fakeOutbox(READY, () => answer.promise);
    let current = true;
    const writes = createConversationWrites({ outbox, enabled: true, isCurrent: () => current });
    const pending = writes.submit("ws-1", send("Late"));
    current = false;
    answer.resolve({} as Awaited<ReturnType<WriteOutbox["enqueue"]>>);
    expect(await pending).toEqual({ kind: "stale" });
  });
});

describe("Send on a withheld message", () => {
  it("sends the record's own operation and body", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", "/sync/ws-1/ops/send", SAVED);
    disk.sql(
      "INSERT INTO outbox (origin, account_id, record) VALUES (?, 'u-1', ?)",
      ORIGIN,
      JSON.stringify({
        format: 1,
        origin: ORIGIN,
        accountId: "u-1",
        workspaceId: "ws-1",
        operationId: "op-kept",
        messageId: "message-kept",
        dependsOn: null,
        target: { kind: "stream", id: "group-1" },
        write: send("Kept text"),
        stage: "queued",
        attempted: false,
        withheld: true,
        pendingSinceMs: null,
        result: null,
      }),
    );
    const outbox = launch(disk, server);
    await ready(outbox);
    const writes = createConversationWrites({ outbox, enabled: true, isCurrent: () => true });
    expect(await writes.retry("op-kept")).toEqual({ kind: "kept" });
    await vi.waitFor(() => expect(requests(server, "send")).toHaveLength(1));
    expect(requests(server, "send")).toEqual([
      { operationId: "op-kept", streamId: "group-1", body: "Kept text" },
    ]);
  });
});

describe("Discard", () => {
  it("deletes nothing when the workspace changes while its confirmation is open", async () => {
    const { outbox, asked } = fakeOutbox(READY);
    let current = true;
    const writes = createConversationWrites({ outbox, enabled: true, isCurrent: () => current });
    const confirmation = deferred<boolean>();
    const pending = confirmation.promise.then(() =>
      writes.discard({ kind: "record", operationId: "op-1" }),
    );
    current = false;
    confirmation.resolve(true);
    expect(await pending).toEqual({ kind: "stale" });
    expect(asked).toEqual([]);
  });
});

describe("a sent draft", () => {
  const sent: Draft = {
    text: "A",
    textRevision: 5,
    title: "Plan",
    titleRevision: 2,
    chosen: "post",
    chosenRevision: 1,
  };
  // What the native field reports when it clears the body sent: its next revision.
  const fieldCleared = (draft: Draft): Draft => ({
    ...draft,
    text: "",
    textRevision: sent.textRevision + 1,
  });

  it("empties the title, then closes New post once the field clears, when nothing changed meanwhile", () => {
    const kept = clearSent(sent, sent);
    expect(kept).toEqual({ ...sent, title: "" });
    expect(closePost(fieldCleared(kept), sent)).toMatchObject({
      text: "",
      title: "",
      chosen: "send",
    });
  });
});

describe("a clear asked of the field", () => {
  const request = { revision: 5, token: 1 };

  it("waits until the field answers, so a second Send can't replace it", () => {
    expect(clearStatus(request, 5, 0)).toBe("waiting");
  });
});

describe("a field change", () => {
  const sent: Draft = {
    text: "A",
    textRevision: 5,
    title: "",
    titleRevision: 2,
    chosen: "post",
    chosenRevision: 1,
  };
  const request = { revision: 5, token: 1 };

  it("closes New post only once the field clears for the request", () => {
    const edit = fieldReport("", 6, 3);
    expect(fieldChanged(sent, edit, request, sent)).toMatchObject({ chosen: "post" });
    const accepted = fieldReport("", 6, 3, { cleared: 1 });
    expect(fieldChanged(sent, accepted, request, sent)).toMatchObject({
      text: "",
      textRevision: 6,
      chosen: "send",
    });
  });
});

describe("a write scope", () => {
  /** A controller for `activation`, as the screen makes one. */
  const controller = (
    outbox: WriteOutbox,
    scope: ReturnType<typeof createWriteScope>,
    activation: WriteActivation,
  ) =>
    createConversationWrites({ outbox, enabled: true, isCurrent: () => scope.shows(activation) });

  it("stops a controller made for another chat in the same store", async () => {
    const { outbox, asked } = fakeOutbox(READY);
    const scope = createWriteScope();
    const store = {};
    const a = { store, target: "group-a" };
    const b = { store, target: "group-b" };
    const leave = scope.show(a);
    const forA = controller(outbox, scope, a);
    const confirmation = deferred<boolean>();
    const pending = confirmation.promise.then(() =>
      forA.discard({ kind: "record", operationId: "op-1" }),
    );
    leave();
    scope.show(b);
    confirmation.resolve(true);
    expect(await pending).toEqual({ kind: "stale" });
    expect(asked).toEqual([]);
    expect(scope.shows(b)).toBe(true);
  });
});

type Enqueued = Parameters<WriteOutbox["enqueue"]>[0];
type Kept = Awaited<ReturnType<WriteOutbox["enqueue"]>>;

/** A fake outbox that keeps every enqueue's input, and answers each as `answer` says. */
function recordingOutbox(
  state: OutboxState = READY,
  answer: () => Promise<Kept> = async () => ({}) as Kept,
) {
  const inputs: Enqueued[] = [];
  const { outbox, asked } = fakeOutbox(state, (input) => {
    inputs.push(input);
    return answer();
  });
  return { outbox, asked, inputs };
}

const react = (messageId: string, state: "added" | "removed" = "added"): ChatWrite => ({
  operation: "react",
  args: { messageId, emoji: "👍", state },
});

describe("a reply's write", () => {
  it("goes at the top of a thread without a parent, and under one when chosen", () => {
    expect(
      replyWrite({ kind: "thread", threadId: "thread-1", parentMessageId: null }, "Top"),
    ).toEqual({ write: { operation: "reply", args: { threadId: "thread-1", body: "Top" } } });
    expect(
      replyWrite({ kind: "thread", threadId: "thread-1", parentMessageId: "m-2" }, "Under"),
    ).toEqual({
      write: {
        operation: "reply",
        args: { threadId: "thread-1", body: "Under", parentMessageId: "m-2" },
      },
    });
  });

  it("is sent in the thread the outbox post or send names once it's saved", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", "/sync/ws-1/ops/send", SAVED);
    server.on(
      "POST",
      "/sync/ws-1/ops/reply",
      ops({ ok: true, state: "saved", threadId: "thread-s" }),
    );
    const outbox = launch(disk, server);
    await ready(outbox);
    const writes = createConversationWrites({ outbox, enabled: true, isCurrent: () => true });
    expect(await writes.submit("ws-1", send("Parent"))).toEqual({ kind: "kept" });
    const parent = outbox.state().records[0];
    if (!parent?.messageId) throw new Error("no parent");
    const reply = replyWrite(
      { kind: "outbox", operationId: parent.operationId, messageId: parent.messageId },
      "Child",
    );
    if (!reply) throw new Error("no reply");
    expect(await writes.submit("ws-1", reply.write, reply.dependsOn)).toEqual({ kind: "kept" });
    await vi.waitFor(() => expect(requests(server, "reply")).toHaveLength(1));
    expect(requests(server, "reply")[0]).toMatchObject({
      threadId: "thread-s",
      parentMessageId: parent.messageId,
      body: "Child",
    });
  });

  it("can't wait for a post or send the server refused, and keeps the text", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on(
      "POST",
      "/sync/ws-1/ops/send",
      ops({ ok: false, refusal: "refused", reason: "Couldn't send" }),
    );
    const outbox = launch(disk, server);
    await ready(outbox);
    const writes = createConversationWrites({ outbox, enabled: true, isCurrent: () => true });
    await writes.submit("ws-1", send("Parent"));
    await vi.waitFor(() => expect(outbox.state().records[0]?.stage).toBe("refused"));
    const parent = outbox.state().records[0];
    if (!parent?.messageId) throw new Error("no parent");
    const reply = replyWrite(
      { kind: "outbox", operationId: parent.operationId, messageId: parent.messageId },
      "Child",
    );
    if (!reply) throw new Error("no reply");
    expect(await writes.submit("ws-1", reply.write, reply.dependsOn)).toEqual({
      kind: "parent-gone",
    });
    expect(outbox.state().records).toHaveLength(1);
  });
});

describe("a reaction", () => {
  const target = { messageId: "m-1", threadId: "thread-1" };
  const HERE = { origin: ORIGIN, accountId: "u-1", workspaceId: "ws-1" };

  it("asks nothing while a Sign out's delete has failed, or for a screen no longer shown", async () => {
    const owed = recordingOutbox({ ...READY, deletion: "failed" });
    expect(
      await createConversationWrites({
        outbox: owed.outbox,
        enabled: true,
        isCurrent: () => true,
      }).react(HERE, target, "👍", "added", null),
    ).toEqual({ kind: "blocked" });
    const gone = recordingOutbox();
    expect(
      await createConversationWrites({
        outbox: gone.outbox,
        enabled: true,
        isCurrent: () => false,
      }).react(HERE, target, "👍", "added", null),
    ).toEqual({ kind: "stale" });
    expect([...owed.asked, ...gone.asked]).toEqual([]);
  });

  it("takes one at a time per message and emoji, while the first is being kept", async () => {
    const held = deferred<Kept>();
    const { outbox, inputs } = recordingOutbox(READY, () => held.promise);
    const writes = createConversationWrites({ outbox, enabled: true, isCurrent: () => true });
    const first = writes.react(HERE, target, "👍", "added", null);
    expect(await writes.react(HERE, target, "👍", "removed", null)).toEqual({ kind: "blocked" });
    // Another message's reaction doesn't wait for it.
    const other = writes.react(HERE, { ...target, messageId: "m-2" }, "👍", "added", null);
    held.resolve({} as Kept);
    expect(await first).toEqual({ kind: "kept" });
    expect(await other).toEqual({ kind: "kept" });
    expect(inputs.map((input) => input.write)).toEqual([react("m-1"), react("m-2")]);
  });

  it("isn't held by another account's, server's or workspace's reaction to the same message ID", async () => {
    const waiting = outboxRecord(react("m-1"));
    const elsewhere = [
      { ...waiting, accountId: "u-2" },
      { ...waiting, origin: "https://other.example.com" },
      { ...waiting, workspaceId: "ws-2" },
    ];
    const { outbox, inputs } = recordingOutbox({ ...READY, records: elsewhere });
    const writes = createConversationWrites({ outbox, enabled: true, isCurrent: () => true });
    expect(await writes.react(HERE, target, "👍", "added", null)).toEqual({ kind: "kept" });
    expect(inputs).toEqual([{ workspaceId: "ws-1", write: react("m-1"), thread: "thread-1" }]);
  });

  it("locks only the emoji whose reaction waits, and cancels it while no request has carried it", async () => {
    const server = testServer();
    const reacts: (() => void)[] = [];
    server.on("POST", "/sync/ws-1/ops/react", () => {
      const answer = deferred<Answer>();
      reacts.push(() => answer.resolve(ops({ ok: true, state: "saved", threadId: "thread-1" })));
      return answer.promise;
    });
    const outbox = launch(keptDisk(), server);
    await ready(outbox);
    const writes = createConversationWrites({ outbox, enabled: true, isCurrent: () => true });
    const ahead = { messageId: "m-0", threadId: "thread-1" };
    expect(await writes.react(HERE, ahead, "👍", "added", null)).toEqual({ kind: "kept" });
    await vi.waitFor(() => expect(reacts).toHaveLength(1));
    expect(await writes.react(HERE, target, "👍", "added", null)).toEqual({ kind: "kept" });
    expect(await writes.react(HERE, target, "❤️", "added", null)).toEqual({ kind: "kept" });
    const waiting = (messageId: string, emoji: string) =>
      outbox
        .state()
        .records.find(
          (record) =>
            record.write.operation === "react" &&
            record.write.args.messageId === messageId &&
            record.write.args.emoji === emoji,
        )?.operationId ?? "";

    expect(await writes.react(HERE, target, "👍", "removed", null)).toEqual({ kind: "blocked" });
    expect(await writes.react(HERE, target, "👍", "removed", waiting("m-1", "👍"))).toEqual({
      kind: "kept",
    });
    expect(await writes.react(HERE, ahead, "👍", "removed", waiting("m-0", "👍"))).toEqual({
      kind: "blocked",
    });
    expect(outbox.state().records.map((record) => record.write.args)).toEqual([
      { messageId: "m-0", emoji: "👍", state: "added" },
      { messageId: "m-1", emoji: "❤️", state: "added" },
    ]);

    reacts[0]?.();
    await vi.waitFor(() => expect(reacts).toHaveLength(2));
    expect(requests(server, "react")).toEqual([
      expect.objectContaining({ messageId: "m-0", emoji: "👍" }),
      expect.objectContaining({ messageId: "m-1", emoji: "❤️" }),
    ]);
    const settled = waiting("m-1", "❤️");
    reacts[1]?.();
    const stage = () =>
      outbox.state().records.find((record) => record.operationId === settled)?.stage;
    await vi.waitFor(() => expect(stage()).toBe("saved"));
    expect(await writes.react(HERE, target, "❤️", "removed", settled)).toEqual({ kind: "blocked" });
    expect(outbox.state().records.map((record) => record.write.args)).toEqual([
      { messageId: "m-0", emoji: "👍", state: "added" },
      { messageId: "m-1", emoji: "❤️", state: "added" },
    ]);
  });
});

describe("a reply whose post or send can't take it", () => {
  const to = { name: "Sam", excerpt: "Plans" };

  it("keeps Send off while it's still chosen, so its text never goes elsewhere", () => {
    expect(replyParentGone({ kind: "parent-gone", replyTo: to }, to)).toBe(true);
  });
});

describe("joined Member per-Group chat gating", () => {
  const groups = [
    {
      id: "g-rw",
      channelWireId: "wire-rw",
      kind: "group" as const,
      access: "read-write" as const,
      threadIds: ["thread-rw"],
    },
    {
      id: "g-ro",
      channelWireId: "wire-ro",
      kind: "group" as const,
      access: "read-only" as const,
      threadIds: ["thread-ro"],
    },
    { id: "g-nowire", kind: "group" as const, access: "read-write" as const, threadIds: ["t-nw"] },
    {
      id: "dm-1",
      channelWireId: "wire-dm",
      kind: "dm" as const,
      access: "read-write" as const,
      threadIds: ["thread-dm"],
    },
  ];

  it("matches streams by engine ID or wire ID and allows writes only on read-write Groups", async () => {
    expect(groupForStream(groups, "g-rw")?.id).toBe("g-rw");
    expect(groupForStream(groups, "wire-rw")?.id).toBe("g-rw");
    expect(groupForStream(groups, "missing")).toBeNull();
    expect(joinedGroupLanes({ type: "both" })).toEqual({ post: true, send: false });
    expect(joinedGroupLanes({ type: "posts" })).toEqual({ post: true, send: false });
    expect(joinedGroupLanes({})).toEqual({ post: true, send: false });
    expect(joinedGroupLanes({ type: "chat" })).toEqual({ post: false, send: false });
    expect(writableJoinedThread(groups, "thread-rw")).toBe(true);
    expect(writableJoinedThread(groups, "thread-ro")).toBe(false);
    expect(writableJoinedThread(groups, "t-nw")).toBe(false);
    expect(writableJoinedThread(groups, "thread-dm")).toBe(false);
    expect(writableJoinedThread(groups, "thread-file-comment")).toBe(false);

    vi.stubEnv("EXPO_PUBLIC_DOHC_PHONE_WRITES", "1");
    vi.resetModules();
    try {
      const phone = await import("../server/phoneWrites");
      expect(phone.writesIn({ joined: true })).toBe(false);
      expect(phone.canWriteGroupChat({ joined: true }, groups[0])).toBe(true);
      expect(phone.canWriteGroupChat({ joined: true }, groups[1])).toBe(false);
      expect(phone.canWriteGroupChat({ joined: true }, groups[2])).toBe(false);
      expect(phone.canWriteGroupChat({ joined: true }, groups[3])).toBe(false);
      expect(phone.canWriteGroupChat({ joined: true }, null)).toBe(false);
      expect(phone.canWriteGroupChat({ joined: false }, null)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});

/** An outbox record of this account, for a fake outbox's state. */
function outboxRecord(write: ChatWrite): OutboxState["records"][number] {
  return {
    origin: ORIGIN,
    accountId: "u-1",
    workspaceId: "ws-1",
    operationId: "op-r",
    messageId: null,
    sequence: 1,
    dependsOn: null,
    target: { kind: "thread", id: "thread-1" },
    write,
    stage: "queued",
    attempted: false,
    withheld: false,
    pendingSinceMs: null,
    result: null,
  };
}
