import { chatMessage, queued } from "./testMessages";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  createAccount,
  type AccountState,
  type SignIn,
  type SignInStore,
  type StoredSignIn,
} from "./account";
import { derivedMessageId, type ChatWrite } from "./chatWrites";
import { createServerClient } from "./client";
import { createOutbox, OutboxError, type Outbox } from "./outbox";
import { pendingSignOuts } from "./pushRegistration";
import { keptDisk, type KeptDisk as Disk } from "./testKeptDisk";
import { deferred, memoryStore, serveSessionEnd, testServer, type Answer } from "./testServer";
import type { ChatMessage } from "./workspaceReads";

type Server = ReturnType<typeof testServer>;

const ORIGIN = "https://dohc.example.com";
const ops = (result: unknown): Answer => ({
  status: 200,
  body: { ok: true, result, cursor: "0.1.1" },
});
const SAVED = (threadId: string, messageId?: string) =>
  ops({ ok: true, state: "saved", threadId, ...(messageId ? { messageId } : {}) });
const PENDING = ops({ ok: true, state: "pending" });
const REFUSED = (reason: string, extra: object = {}) =>
  ops({ ok: false, refusal: "refused", reason, ...extra });
/** A request the test never answers: it waits until its signal aborts. */
const held = () => new Promise<Answer>(() => {});

const post = (body: string, groupId = "group-1"): ChatWrite => ({
  operation: "post",
  args: { groupId, body },
});
const send = (body: string, streamId = "dm-1"): ChatWrite => ({
  operation: "send",
  args: { streamId, body },
});
const reply = (body: string, threadId: string | null = "thread-1"): ChatWrite => ({
  operation: "reply",
  args: { threadId, body },
});
const react = (emoji = "👍", messageId = "message-x"): ChatWrite => ({
  operation: "react",
  args: { messageId, emoji, state: "added" },
});

/** Lets every answer already given land: no timer, only the macrotask after the answers' callbacks. */
const settled = () => new Promise<void>((resolve) => setImmediate(resolve));
const path = (operation: string) => `/sync/ws-1/ops/${operation}`;
const requests = (server: Server, operation: string) =>
  server.calls.filter((call) => call.path === path(operation)).map((call) => call.body);
const ME = { origin: ORIGIN, userId: "u-1" };

/** A record as an earlier run left it, for account u-1 in ws-1 unless `fields` says otherwise. */
function placeRecord(disk: Disk, sequence: number, fields: Record<string, unknown>) {
  const record = {
    format: 1,
    origin: ORIGIN,
    accountId: "u-1",
    workspaceId: "ws-1",
    messageId: null,
    ...queued,
    target: null,
    ...fields,
  };
  placeRow(disk, sequence, JSON.stringify(record), String(record.accountId));
}

/** A row as an earlier build left it, whose record this build may not read. */
const placeRow = (disk: Disk, sequence: number, record: string, accountId = "u-1") =>
  disk.sql(
    "INSERT INTO outbox (sequence, origin, account_id, record) VALUES (?, ?, ?, ?)",
    sequence,
    ORIGIN,
    accountId,
    record,
  );

/** The phone's sign-in, as the account gives it: a generation that ends at sign-out, a 401 and another sign-in. */
function fakeAccount(onSignOut: (leave: () => Promise<void>) => Promise<void>) {
  let state: AccountState = { status: "loading" };
  let generation = 0;
  let controller = new AbortController();
  const listeners = new Set<() => void>();
  const set = (next: AccountState) => {
    state = next;
    for (const listener of listeners) listener();
  };
  const advance = () => {
    generation += 1;
    controller.abort();
    controller = new AbortController();
    return generation;
  };
  return {
    state: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    signIn(server: Server, userId = "u-1"): SignIn {
      const id = advance();
      const signIn: SignIn = {
        origin: server.origin,
        userId,
        email: `${userId}@example.com`,
        isCurrent: () => id === generation,
        accountName: async () => "Ice",
        client: createServerClient({
          origin: server.origin,
          token: `tok-${id}`,
          fetch: server.fetch,
          signal: controller.signal,
          onSignedOut: () => {
            if (id !== generation) return;
            advance();
            set({
              status: "signed-out",
              origin: server.origin,
              ended: true,
              forgetFailed: false,
              pendingSignOut: null,
            });
          },
        }),
      };
      set({ status: "signed-in", signIn });
      return signIn;
    },
    /** As the account's Sign out: the outbox's delete, which ends the sign-in when it calls `leave`. */
    signOut() {
      return onSignOut(async () => {
        advance();
        set({
          status: "signed-out",
          origin: null,
          ended: false,
          forgetFailed: false,
          pendingSignOut: null,
        });
      });
    },
  };
}

/** Retry waits the test ends, by `release` or the outbox's `wake`. */
function waits() {
  const pending: { readonly ms: number; readonly release: () => void }[] = [];
  return {
    pending,
    sleep: (ms: number, signal: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        pending.push({ ms, release: resolve });
        signal.addEventListener("abort", () => reject(new Error("cut short")));
      }),
    release() {
      for (const wait of pending.splice(0)) wait.release();
    },
  };
}

/** One run of the app over `disk`, signed in to `server` when given. */
function launch(disk: Disk, server?: Server) {
  const wait = waits();
  const outbox = createOutbox({ store: disk.launch(), sleep: wait.sleep });
  const account = fakeAccount((leave) => outbox.signOut(leave));
  const stop = outbox.follow(account);
  if (server) account.signIn(server);
  return { outbox, account, stop, wait };
}

const SIGNED_IN: StoredSignIn = {
  origin: ORIGIN,
  token: "tok-1",
  userId: "u-1",
  email: "ice@example.com",
};

/** One run of the app as production wires it over `store`: the real account, the outbox, and the registration rows. */
function launchReal(disk: Disk, server: Server, store: SignInStore, kept = disk.launch()) {
  const outbox = createOutbox({ store: kept, sleep: waits().sleep });
  const account = createAccount({
    store,
    fetch: server.fetch,
    sleep: async () => {},
    onSignOut: (leave, ending) => outbox.signOut(leave, ending),
    pendingSignOuts: pendingSignOuts(kept),
  });
  const stop = outbox.follow(account);
  return { outbox, account, stop };
}

const ready = (outbox: Outbox) => vi.waitFor(() => expect(outbox.state().status).toBe("ready"));
const record = (outbox: Outbox, sequence: number) =>
  outbox.state().records.find((entry) => entry.sequence === sequence);
const stages = (outbox: Outbox) => outbox.state().records.map((entry) => entry.stage);

/** Answers each request to `operation` when the test says. */
function answerLater(server: Server, operation: string) {
  const calls: { readonly body: unknown; readonly answer: (answer: Answer) => void }[] = [];
  server.on("POST", path(operation), (call) => {
    const answer = deferred<Answer>();
    calls.push({ body: call.body, answer: answer.resolve });
    return answer.promise;
  });
  return calls;
}

const message = (id: string, extra: Partial<ChatMessage> = {}): ChatMessage =>
  chatMessage({
    id,
    threadId: "thread-1",
    ...extra,
  });

describe("enqueue", () => {
  it("resolves once the record is on disk, with its derived message ID, and the record and the order survive a relaunch", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", path("post"), held);
    const first = launch(disk, server);
    await ready(first.outbox);
    const queued = await first.outbox.enqueue({ workspaceId: "ws-1", write: post("Hello") });
    expect(queued).toMatchObject({
      origin: server.origin,
      accountId: "u-1",
      workspaceId: "ws-1",
      sequence: 1,
      // It could send at once, so its "sending" mark was the commit that made it sendable.
      stage: "sending",
      attempted: true,
      withheld: false,
      dependsOn: null,
    });
    expect(queued.messageId).toBe(
      await derivedMessageId("u-1", "ws-1", queued.operationId, post("Hello")),
    );
    expect(disk.rows()).toEqual([1]);
    await vi.waitFor(() => expect(requests(server, "post")).toHaveLength(1));
    first.stop();

    const second = launch(disk, server);
    await ready(second.outbox);
    expect(second.outbox.state().records).toEqual([
      expect.objectContaining({
        operationId: queued.operationId,
        messageId: queued.messageId,
        sequence: 1,
        write: post("Hello"),
        stage: "sending",
        attempted: true,
      }),
    ]);
    const next = await second.outbox.enqueue({ workspaceId: "ws-1", write: post("Again") });
    expect(next.sequence).toBe(2);
    expect(next.operationId).not.toBe(queued.operationId);
    second.stop();
  });

  it.each([false, true])(
    "never shows a write as kept when its insert's commit fails (landed: %s), withholds it across a relaunch, and sends it once on retry",
    async (lands) => {
      const disk = keptDisk();
      const server = testServer();
      server.on("POST", path("post"), SAVED("thread-p"));
      const first = launch(disk, server);
      await ready(first.outbox);
      disk.failCommits = { match: /RETURNING/, lands };
      const error = await first.outbox
        .enqueue({ workspaceId: "ws-1", write: post("Maybe") })
        .catch((reason: unknown) => reason);
      const operationId = error instanceof OutboxError ? error.operationId : null;
      expect(error instanceof OutboxError && error.kind).toBe("indeterminate");
      expect(first.outbox.state().records).toEqual([
        expect.objectContaining({ operationId, withheld: true, stage: "queued" }),
      ]);
      // The insert is withheld, so one that stood can't send; one that didn't leaves nothing.
      expect(disk.record(1)).toEqual(lands ? expect.objectContaining({ withheld: true }) : null);
      expect(first.outbox.signOutCounts()).toEqual({ unsent: 1, maySend: 0 });
      await settled();
      expect(requests(server, "post")).toHaveLength(0);
      disk.failCommits = null;
      // Where nothing stood, a relaunch has nothing to send, and this run's retry writes it.
      let run = first;
      if (lands) {
        disk.crash();
        run = launch(disk, server);
        await ready(run.outbox);
        await settled();
        expect(record(run.outbox, 1)).toMatchObject({ operationId, withheld: true });
        expect(requests(server, "post")).toHaveLength(0);
      }
      await expect(run.outbox.retryEnqueue(operationId ?? "")).resolves.toMatchObject({
        operationId,
        withheld: false,
        sequence: 1,
      });
      await vi.waitFor(() => expect(record(run.outbox, 1)?.stage).toBe("saved"));
      expect(requests(server, "post")).toEqual([
        { operationId, groupId: "group-1", body: "Maybe" },
      ]);
      run.stop();
    },
  );

  it("keeps a write under the ID its caller gives, and refuses one a record already has", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", path("post"), SAVED("thread-p"));
    const { outbox, stop } = launch(disk, server);
    await ready(outbox);
    const input = { workspaceId: "ws-1", write: post("Once"), operationId: "mine" };
    await expect(outbox.enqueue(input)).resolves.toMatchObject({ operationId: "mine" });
    await expect(outbox.enqueue({ ...input, workspaceId: "ws-2" })).rejects.toEqual(
      new OutboxError("invalid"),
    );
    expect(disk.rows()).toHaveLength(1);
    stop();
  });

  it("refuses with nothing written when no account is signed in, and a reaction without its thread", async () => {
    const disk = keptDisk();
    const { outbox, account } = launch(disk);
    await ready(outbox);
    await expect(outbox.enqueue({ workspaceId: "ws-1", write: post("Hi") })).rejects.toEqual(
      new OutboxError("closed"),
    );
    account.signIn(testServer());
    await expect(outbox.enqueue({ workspaceId: "ws-1", write: react() })).rejects.toEqual(
      new OutboxError("invalid"),
    );
    expect(disk.rows()).toEqual([]);
  });
});

describe("order", () => {
  it("sends one record at a time per thread, in sequence, across a relaunch", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", path("reply"), held);
    const first = launch(disk, server);
    await ready(first.outbox);
    const a = await first.outbox.enqueue({ workspaceId: "ws-1", write: reply("A") });
    const b = await first.outbox.enqueue({ workspaceId: "ws-1", write: reply("B") });
    const c = await first.outbox.enqueue({ workspaceId: "ws-1", write: reply("C", "thread-2") });
    await vi.waitFor(() => expect(requests(server, "reply")).toHaveLength(2));
    expect(requests(server, "reply")).toEqual([
      { operationId: a.operationId, threadId: "thread-1", body: "A" },
      { operationId: c.operationId, threadId: "thread-2", body: "C" },
    ]);
    first.stop();

    server.calls.length = 0;
    const calls = answerLater(server, "reply");
    const second = launch(disk, server);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls.map((call) => call.body)).toEqual([
      { operationId: a.operationId, threadId: "thread-1", body: "A" },
      { operationId: c.operationId, threadId: "thread-2", body: "C" },
    ]);
    calls[0]?.answer(SAVED("thread-1", "message-a"));
    await vi.waitFor(() => expect(calls).toHaveLength(3));
    expect(calls[2]?.body).toEqual({ operationId: b.operationId, threadId: "thread-1", body: "B" });
    expect(record(second.outbox, 1)?.stage).toBe("saved");
    second.stop();
  });
});

describe("dependencies", () => {
  it("hold a reply until its outbox send is saved, then send it to the thread the send joined", async () => {
    const disk = keptDisk();
    const server = testServer();
    const sends = answerLater(server, "send");
    const replies = answerLater(server, "reply");
    const { outbox, stop } = launch(disk, server);
    await ready(outbox);
    const parent = await outbox.enqueue({ workspaceId: "ws-1", write: send("Lunch?") });
    const child = await outbox.enqueue({
      workspaceId: "ws-1",
      write: reply("Noon works", null),
      dependsOn: parent.operationId,
    });
    await vi.waitFor(() => expect(sends).toHaveLength(1));
    await settled();
    expect(replies).toHaveLength(0);

    // The send joined a running conversation, not a thread of its own.
    sends[0]?.answer(SAVED("thread-running", "message-s"));
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    expect(replies[0]?.body).toEqual({
      operationId: child.operationId,
      threadId: "thread-running",
      body: "Noon works",
    });
    expect(disk.record(2)).toMatchObject({
      write: { args: { threadId: "thread-running" } },
      target: { kind: "thread", id: "thread-running" },
    });
    stop();
  });

  it("refuse every reply waiting on a refused post, keeping their text, and send none of them", async () => {
    const disk = keptDisk();
    const server = testServer();
    const posts = answerLater(server, "post");
    server.on("POST", path("reply"), held);
    const { outbox, stop } = launch(disk, server);
    await ready(outbox);
    const parent = await outbox.enqueue({ workspaceId: "ws-1", write: post("Plans") });
    await outbox.enqueue({
      workspaceId: "ws-1",
      write: reply("First", null),
      dependsOn: parent.operationId,
    });
    await outbox.enqueue({
      workspaceId: "ws-1",
      write: reply("Second", null),
      dependsOn: parent.operationId,
    });
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    posts[0]?.answer(REFUSED("Couldn't send"));

    const refusal = {
      kind: "refused",
      reason: "The message it replies to wasn't sent",
      threadId: null,
      winnerMessageId: null,
    };
    await vi.waitFor(() => expect(stages(outbox)).toEqual(["refused", "refused", "refused"]));
    expect(outbox.state().records.slice(1)).toEqual([
      expect.objectContaining({ write: reply("First", null), result: refusal, attempted: false }),
      expect.objectContaining({ write: reply("Second", null), result: refusal, attempted: false }),
    ]);
    expect(requests(server, "reply")).toHaveLength(0);
    stop();

    const relaunch = launch(disk);
    await ready(relaunch.outbox);
    expect(
      relaunch.outbox
        .state()
        .records.map((entry) => entry.result?.kind === "refused" && entry.result.reason),
    ).toEqual([
      "Couldn't send",
      "The message it replies to wasn't sent",
      "The message it replies to wasn't sent",
    ]);
  });
});

describe("asking again", () => {
  it("keeps both answers through a storage limit and restart, but stops at a size refusal", async () => {
    const disk = keptDisk();
    const server = testServer();
    const full = { status: 413, body: { ok: false, code: "quota_exceeded" } };
    server.on(
      "POST",
      path("reply"),
      ops({ ok: true, state: "pending", code: "quota_exceeded" }),
      full,
    );
    const first = launch(disk, server);
    await ready(first.outbox);
    for (const id of ["one", "two"]) {
      await first.outbox.enqueue({
        workspaceId: "ws-1",
        write: {
          operation: "reply",
          args: {
            threadId: id,
            body: `Yes\nNote ${id}`,
            resolves: { messageId: id, chosenOption: "Yes" },
          },
        },
      });
    }
    await vi.waitFor(() =>
      expect(first.outbox.state().records.map((row) => row.held)).toEqual(["quota", "quota"]),
    );
    first.stop();
    disk.crash();
    const attempted = requests(server, "reply");
    server.on("POST", path("reply"), SAVED("one"), {
      status: 413,
      body: { ok: false, code: "payload_too_large" },
    });
    const next = launch(disk, server);
    await vi.waitFor(() => expect(stages(next.outbox)).toEqual(["saved", "refused"]));
    expect(requests(server, "reply").slice(2)).toEqual(attempted);
    next.stop();
  });

  it("re-asks after offline, busy, unreadable and pending answers with the same ID and arguments", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on(
      "POST",
      path("reply"),
      "offline",
      { status: 503 },
      { status: 200, body: { ok: true } },
      { status: 500 },
      PENDING,
      SAVED("thread-1", "message-r"),
    );
    const { outbox, stop, wait } = launch(disk, server);
    await ready(outbox);
    const queued = await outbox.enqueue({ workspaceId: "ws-1", write: reply("Hi") });
    // Each answer but the last leaves the sender waiting to ask again. Wake it
    // once it waits, so each step has its own wait and none lands mid-request.
    for (let answered = 1; answered < 6; answered += 1) {
      await vi.waitFor(() => expect(wait.pending).toHaveLength(answered));
      outbox.wake();
    }
    await vi.waitFor(() => expect(record(outbox, 1)?.stage).toBe("saved"));
    const sent = requests(server, "reply");
    expect(sent).toHaveLength(6);
    for (const body of sent)
      expect(body).toEqual({ operationId: queued.operationId, threadId: "thread-1", body: "Hi" });
    expect(record(outbox, 1)).toMatchObject({
      result: { kind: "saved", threadId: "thread-1", messageId: "message-r" },
      pendingSinceMs: null,
    });
    stop();
  });
});

describe("the handoff to reads", () => {
  it("keeps a saved record until a read of its own account and workspace shows its result", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", path("post"), SAVED("thread-p", "message-p"));
    server.on("POST", path("react"), SAVED("thread-1"));
    server.on("POST", path("reply"), SAVED("thread-1", "message-a"));
    const { outbox, stop } = launch(disk, server);
    await ready(outbox);
    await outbox.enqueue({ workspaceId: "ws-1", write: post("Plans") });
    await outbox.enqueue({ workspaceId: "ws-1", write: react(), thread: "thread-x" });
    await outbox.enqueue({
      workspaceId: "ws-1",
      write: {
        operation: "reply",
        args: { threadId: "thread-1", body: "Friday", resolves: { messageId: "message-q" } },
      },
    });
    await vi.waitFor(() => expect(stages(outbox)).toEqual(["saved", "saved", "saved"]));

    // Reads that don't show the results, or that are another account's or workspace's, keep every record.
    outbox.handoff(ME, "ws-1", [
      message("message-x"),
      message("message-q", { needsDecision: true, decisionState: "open" }),
      message("message-a"),
    ]);
    outbox.handoff({ origin: ORIGIN, userId: "u-2" }, "ws-1", [message("message-p")]);
    outbox.handoff({ origin: "https://other.example.com", userId: "u-1" }, "ws-1", [
      message("message-p"),
    ]);
    outbox.handoff(ME, "ws-2", [message("message-p")]);
    await settled();
    expect(outbox.state().records).toHaveLength(3);
    expect(disk.rows()).toHaveLength(3);

    const reaction = {
      emoji: "👍",
      authorId: "u-1",
      authorKind: "human",
      authorName: "Ice",
      atMs: 1,
    } as const;
    outbox.handoff(ME, "ws-1", [
      message("message-p"),
      message("message-x", { reactions: [reaction] }),
      message("message-q", {
        needsDecision: true,
        decisionState: "resolved",
        resolvedByMessageId: "message-a",
      }),
      message("message-a"),
    ]);
    await vi.waitFor(() => expect(outbox.state().records).toEqual([]));
    expect(disk.rows()).toEqual([]);
    stop();
  });

  it("deletes a shown reaction with the earlier saved ones to its message and emoji, and keeps every other", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", path("react"), SAVED("thread-1"));
    const { outbox, stop } = launch(disk, server);
    await ready(outbox);
    const reactTo = (messageId: string, emoji: string, state: "added" | "removed") =>
      outbox.enqueue({
        workspaceId: "ws-1",
        write: { operation: "react", args: { messageId, emoji, state } },
        thread: "thread-x",
      });
    await reactTo("message-x", "👍", "added");
    await reactTo("message-y", "👍", "added");
    // The same emoji as the relay stores it, taken off and put back.
    await reactTo("message-x", " 👍 ", "removed");
    await reactTo("message-x", "👍", "added");
    await reactTo("message-x", "🎉", "added");
    // Taken off after the newest one a read shows.
    await reactTo("message-y", "👍", "removed");
    await vi.waitFor(() => expect(stages(outbox)).toEqual(Array(6).fill("saved")));

    const mine = (emoji: string) =>
      ({ emoji, authorId: "u-1", authorKind: "human", authorName: "Ice", atMs: 1 }) as const;
    outbox.handoff(ME, "ws-1", [
      message("message-x", { reactions: [mine("👍")] }),
      message("message-y", { reactions: [mine("👍")] }),
    ]);
    await vi.waitFor(() => expect(disk.rows()).toEqual([5, 6]));
    expect(outbox.state().records.map((entry) => entry.sequence)).toEqual([5, 6]);
    stop();
  });
});

describe("account isolation", () => {
  it("pauses at a 401 and keeps every record, then sends with the same ID when the account signs in again", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", path("post"), { status: 401, body: { ok: false } });
    const { outbox, account, stop } = launch(disk, server);
    await ready(outbox);
    const queued = await outbox.enqueue({ workspaceId: "ws-1", write: post("Hello") });
    await vi.waitFor(() =>
      expect(account.state()).toMatchObject({ status: "signed-out", ended: true }),
    );
    outbox.wake();
    await settled();
    expect(requests(server, "post")).toHaveLength(1);
    expect(outbox.state().records).toEqual([
      expect.objectContaining({
        operationId: queued.operationId,
        stage: "sending",
        attempted: true,
      }),
    ]);
    expect(disk.rows()).toEqual([1]);
    expect(outbox.signOutCounts()).toEqual({ unsent: 0, maySend: 1 });

    server.on("POST", path("post"), SAVED("thread-p", "message-p"));
    account.signIn(server);
    await vi.waitFor(() => expect(record(outbox, 1)?.stage).toBe("saved"));
    expect(requests(server, "post")).toEqual([
      { operationId: queued.operationId, groupId: "group-1", body: "Hello" },
      { operationId: queued.operationId, groupId: "group-1", body: "Hello" },
    ]);
    stop();
  });

  it("never sends a record with another account's session, or the same account's on another server", async () => {
    const disk = keptDisk();
    const a = testServer("https://a.example.com");
    const b = testServer("https://b.example.com");
    a.on("POST", path("post"), held);
    b.on("POST", path("post"), SAVED("thread-p", "message-p"));
    const { outbox, account, stop } = launch(disk, a);
    await ready(outbox);
    const theirs = await outbox.enqueue({ workspaceId: "ws-1", write: post("From u-1") });
    await vi.waitFor(() => expect(requests(a, "post")).toHaveLength(1));

    // Another account signs in on the same server, as after a 401.
    a.on("POST", path("post"), SAVED("thread-p", "message-p"));
    account.signIn(a, "u-2");
    expect(a.calls[0]?.signal.aborted).toBe(true);
    const mine = await outbox.enqueue({ workspaceId: "ws-1", write: post("From u-2") });
    await vi.waitFor(() => expect(record(outbox, mine.sequence)?.stage).toBe("saved"));
    outbox.wake();
    await settled();
    expect(requests(a, "post")).toEqual([
      { operationId: theirs.operationId, groupId: "group-1", body: "From u-1" },
      { operationId: mine.operationId, groupId: "group-1", body: "From u-2" },
    ]);
    expect(mine.accountId).toBe("u-2");

    // The first account, on another server.
    account.signIn(b, "u-1");
    outbox.wake();
    await settled();
    expect(b.calls).toHaveLength(0);
    expect(record(outbox, theirs.sequence)).toMatchObject({
      stage: "sending",
      accountId: "u-1",
      origin: a.origin,
    });
    stop();
  });
});

describe("two accounts' rows", () => {
  it("never cross: each account sends, counts, discards and signs out of its own rows only", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", path("post"), held);
    for (const [sequence, accountId] of [
      [1, "u-1"],
      [2, "u-2"],
    ] as const)
      placeRecord(disk, sequence, {
        operationId: `op-${accountId}`,
        accountId,
        write: post(`From ${accountId}`),
        target: { kind: "stream", id: "group-1" },
      });
    placeRow(disk, 3, "{ broken", "u-1");
    const { outbox, account, stop } = launch(disk);
    await ready(outbox);
    account.signIn(server, "u-2");
    await vi.waitFor(() => expect(requests(server, "post")).toHaveLength(1));
    expect(requests(server, "post")).toEqual([
      { operationId: "op-u-2", groupId: "group-1", body: "From u-2" },
    ]);
    expect(outbox.state().unreadable).toEqual([]);
    expect(outbox.signOutCounts()).toEqual({ unsent: 0, maySend: 1 });
    await expect(outbox.discard({ kind: "record", operationId: "op-u-1" })).rejects.toEqual(
      new OutboxError("invalid"),
    );

    await account.signOut();
    expect(disk.rows()).toEqual([1, 3]);
    expect(outbox.state().records.map((entry) => entry.accountId)).toEqual(["u-1"]);

    account.signIn(server, "u-1");
    await vi.waitFor(() => expect(requests(server, "post")).toHaveLength(2));
    expect(requests(server, "post")[1]).toEqual({
      operationId: "op-u-1",
      groupId: "group-1",
      body: "From u-1",
    });
    expect(outbox.signOutCounts()).toEqual({ unsent: 1, maySend: 1 });
    stop();
  });
});

describe("a damaged kept.db", () => {
  it("shows the damage, replaces nothing, and starts again only once the person deletes it", async () => {
    const disk = keptDisk();
    writeFileSync(disk.path, "not a database ".repeat(400));
    const server = testServer();
    server.on("POST", path("post"), SAVED("thread-p"));
    const first = launch(disk, server);
    await vi.waitFor(() => expect(first.outbox.state().status).toBe("damaged"));
    first.outbox.wake();
    await settled();
    expect(first.outbox.state().status).toBe("damaged");
    expect(first.outbox.signOutCounts()).toBeNull();
    await expect(first.outbox.enqueue({ workspaceId: "ws-1", write: post("No") })).rejects.toEqual(
      new OutboxError("closed"),
    );
    first.stop();
    const second = launch(disk, server);
    await vi.waitFor(() => expect(second.outbox.state().status).toBe("damaged"));

    await second.outbox.deleteDamaged();
    await ready(second.outbox);
    await second.outbox.enqueue({ workspaceId: "ws-1", write: post("After") });
    await vi.waitFor(() => expect(requests(server, "post")).toHaveLength(1));
    second.stop();
  });

  it("goes at Sign out only once the person has agreed to lose all of it", async () => {
    const disk = keptDisk();
    writeFileSync(disk.path, "not a database ".repeat(400));
    const { outbox, stop } = launch(disk, testServer());
    await vi.waitFor(() => expect(outbox.state().status).toBe("damaged"));
    let left = 0;
    const leave = async () => void (left += 1);
    // They agreed to lose their own work, before the file was found damaged.
    await expect(outbox.signOut(leave)).rejects.toEqual(new OutboxError("not-deleted"));
    await vi.waitFor(() => expect(outbox.state().status).toBe("damaged"));
    expect(left).toBe(0);
    expect(readFileSync(disk.path, "utf8")).toContain("not a database");
    outbox.agreeToDestroy();
    await outbox.signOut(leave);
    expect(left).toBe(1);
    expect(outbox.state().status).toBe("ready");
    stop();
  });

  it("goes only for the file the person agreed about, not one damaged later", async () => {
    const disk = keptDisk();
    writeFileSync(disk.path, "not a database ".repeat(400));
    const { outbox, stop } = launch(disk, testServer());
    await vi.waitFor(() => expect(outbox.state().status).toBe("damaged"));
    outbox.agreeToDestroy();
    await outbox.deleteDamaged();
    await ready(outbox);
    disk.damaged = true;
    await expect(outbox.enqueue({ workspaceId: "ws-1", write: post("Kept") })).rejects.toThrow();
    expect(outbox.state().status).toBe("damaged");
    await expect(outbox.signOut(async () => undefined)).rejects.toEqual(
      new OutboxError("not-deleted"),
    );
    expect(existsSync(disk.path)).toBe(true);
    stop();
  });
});

describe("Sign out on disk", () => {
  it("leaves none of the deleted messages' text in kept.db or its WAL", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", path("post"), PENDING);
    const { outbox, account, stop, wait } = launch(disk, server);
    await ready(outbox);
    const body = "Private words 7f3a9c";
    await outbox.enqueue({ workspaceId: "ws-1", write: post(body) });
    await vi.waitFor(() => expect(wait.pending).toHaveLength(1));
    const onFile = () =>
      [disk.path, `${disk.path}-wal`]
        .filter((file) => existsSync(file))
        .some((file) => readFileSync(file).includes(body));
    expect(onFile()).toBe(true);
    await account.signOut();
    expect(disk.rows()).toEqual([]);
    expect(onFile()).toBe(false);
    stop();
  });
});

describe("signing out", () => {
  it("wins over a disk write in flight: the record goes once the write lands", async () => {
    const disk = keptDisk();
    const server = testServer();
    const calls = answerLater(server, "post");
    const { outbox, account } = launch(disk, server);
    await ready(outbox);
    await outbox.enqueue({ workspaceId: "ws-1", write: post("Hello") });
    await vi.waitFor(() => expect(calls).toHaveLength(1));

    const release = disk.holdCommits();
    calls[0]?.answer(SAVED("thread-p", "message-p"));
    await vi.waitFor(() => expect(disk.waiting()).toBe(1));
    const signingOut = account.signOut();
    expect(outbox.state().records).toEqual([]);
    expect(outbox.signOutCounts()).toBeNull();
    release();
    await signingOut;
    expect(disk.rows()).toEqual([]);
    expect(outbox.state()).toMatchObject({ status: "ready", records: [] });
  });

  it("says whose rows it deleted once a session has ended, and that a damaged file went whole", async () => {
    const disk = keptDisk();
    const outbox = createOutbox({ store: disk.launch(), sleep: waits().sleep });
    const listeners = new Set<() => void>();
    let state = { status: "signed-out" } as AccountState;
    const become = (userId: string | null) => {
      const signIn = userId && { origin: ORIGIN, userId, isCurrent: () => true };
      state = (signIn ? { status: "signed-in", signIn } : { status: "signed-out" }) as AccountState;
      for (const listener of listeners) listener();
    };
    const stop = outbox.follow({
      state: () => state,
      subscribe: (listener) => (listeners.add(listener), () => listeners.delete(listener)),
    });
    await ready(outbox);
    // Ana's session ends, then Ben's does while Sign out asks, so the account is no longer known to its caller.
    for (const userId of ["ana", null, "ben", null]) become(userId);
    const deleted: unknown[] = [];
    const leave = async (accounts: unknown) => void deleted.push(accounts);
    await outbox.signOut(leave, null);
    become("ana");
    disk.damaged = true;
    await expect(outbox.enqueue({ workspaceId: "ws-1", write: post("Kept") })).rejects.toThrow();
    expect(outbox.state().status).toBe("damaged");
    outbox.agreeToDestroy();
    await outbox.signOut(leave, null);
    expect(deleted).toEqual([[{ origin: ORIGIN, userId: "ben" }], null]);
    stop();
  });
});

describe("discard", () => {
  it("deletes an owned record and stops its sender, so a later answer, or a relaunch, brings nothing back", async () => {
    const disk = keptDisk();
    const server = testServer();
    const posts = answerLater(server, "post");
    const first = launch(disk, server);
    await ready(first.outbox);
    const queued = await first.outbox.enqueue({ workspaceId: "ws-1", write: post("Hello") });
    await vi.waitFor(() => expect(posts).toHaveLength(1));

    // The server saves it while the discard's withheld write is under way.
    const release = disk.holdCommits();
    const discarding = first.outbox.discard({ kind: "record", operationId: queued.operationId });
    await vi.waitFor(() => expect(disk.waiting()).toBe(1));
    expect(server.calls[0]?.signal.aborted).toBe(true);
    posts[0]?.answer(SAVED("thread-p", queued.messageId ?? ""));
    release();
    await discarding;
    expect(first.outbox.state().records).toEqual([]);
    expect(disk.rows()).toEqual([]);
    first.outbox.wake();
    await settled();
    expect(first.outbox.state().records).toEqual([]);
    expect(disk.rows()).toEqual([]);
    expect(requests(server, "post")).toHaveLength(1);
    expect(first.outbox.signOutCounts()).toEqual({ unsent: 0, maySend: 0 });
    first.stop();

    const second = launch(disk, server);
    await ready(second.outbox);
    await settled();
    expect(second.outbox.state().records).toEqual([]);
    expect(requests(server, "post")).toHaveLength(1);
    second.stop();
  });
});

describe("signing out with the account's token store", () => {
  /** A signed-in run with one queued record whose request the server holds. */
  async function signedInWithRecord(disk: Disk, server: Server, store: SignInStore) {
    server.on("POST", path("post"), held);
    serveSessionEnd(server);
    const run = launchReal(disk, server, store);
    await run.account.restore();
    await ready(run.outbox);
    await run.outbox.enqueue({ workspaceId: "ws-1", write: post("Hello") });
    await vi.waitFor(() => expect(requests(server, "post")).toHaveLength(1));
    return run;
  }

  it("can send from another server after a relaunch with an unreachable sign-out", async () => {
    const disk = keptDisk();
    const tokens = memoryStore(SIGNED_IN);
    // A previous build saved the sign-out before it could reach the old server.
    await pendingSignOuts(disk.launch()).begin(SIGNED_IN);
    const old = testServer();
    old.on("GET", "/sync/account/sessions", "offline");
    const next = testServer("https://new.example.com");
    const run = launchReal(
      disk,
      {
        ...old,
        fetch: (url, init) => (url.startsWith(next.origin) ? next : old).fetch(url, init),
      },
      tokens.store,
    );
    await run.account.restore();
    await vi.waitFor(() => expect(run.account.state()).toMatchObject({ pendingSignOut: "failed" }));
    expect(run.outbox.holding()).toBe(false);
    expect(tokens.current()).toEqual(SIGNED_IN);
    await run.account.forgetPendingSignOut(run.account.state());
    expect(tokens.current()).toBeNull();
    expect(await pendingSignOuts(disk.launch()).isPending(SIGNED_IN)).toBe(false);
    next.on("POST", "/api/auth/device/code", {
      status: 200,
      body: { device_code: "d", user_code: "CODE1234", expires_in: 600, interval: 3 },
    });
    next.on("POST", "/api/auth/device/token", { status: 200, body: { access_token: "tok-2" } });
    next.on("GET", "/api/auth/get-session", {
      status: 200,
      body: { user: { id: "u-2", email: "sam@example.com" } },
    });
    next.on("POST", path("post"), held);
    expect(await run.account.signIn(next.origin, vi.fn())).toBe("signed-in");
    await ready(run.outbox);
    await run.outbox.enqueue({ workspaceId: "ws-1", write: post("From the new account") });
    await vi.waitFor(() => expect(requests(next, "post")).toHaveLength(1));
    expect(old.paths()).toEqual(["GET /sync/account/sessions"]);
    expect(next.calls.at(-1)?.headers.authorization).toBe("Bearer tok-2");
    run.stop();
  });

  it("keeps a pending sign-out after agreeing to replace a damaged store while offline", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("GET", "/sync/account/sessions", "offline");
    const tokens = memoryStore(SIGNED_IN);
    const kept = disk.launch();
    const first = launchReal(disk, server, tokens.store, kept);
    await first.account.restore();
    await ready(first.outbox);
    await expect(first.account.signOut()).rejects.toThrow();
    // Discover damage on Retry, after the original cleanup. Only the confirmed retry can replace the file.
    await kept.destroy();
    writeFileSync(disk.path, "not a database ".repeat(400));
    await expect(first.account.signOut()).rejects.toThrow();
    await vi.waitFor(() => expect(first.outbox.state().status).toBe("damaged"));
    first.outbox.agreeToDestroy();
    await expect(first.account.signOut()).rejects.toThrow();
    first.stop();
    disk.crash();
    const next = launchReal(disk, server, tokens.store);
    await next.account.restore();
    expect(next.account.state().status).toBe("signed-out");
    await vi.waitFor(() =>
      expect(next.account.state()).toMatchObject({ pendingSignOut: "failed" }),
    );
    next.stop();
  });

  it("deletes the account's rows in one commit, then the token", async () => {
    const disk = keptDisk();
    const server = testServer();
    const tokens = memoryStore(SIGNED_IN);
    let atClear: number[] | null = null;
    const store: SignInStore = {
      ...tokens.store,
      clear: async () => {
        atClear = disk.rows();
        await tokens.store.clear();
      },
    };
    const first = await signedInWithRecord(disk, server, store);
    expect(disk.rows()).toEqual([1]);
    await first.account.signOut();
    expect(atClear).toEqual([]);
    expect(tokens.current()).toBeNull();
    expect(disk.rows()).toEqual([]);
    first.stop();

    const next = launchReal(disk, server, tokens.store);
    await next.account.restore();
    await ready(next.outbox);
    expect(next.account.state().status).toBe("signed-out");
    expect(next.outbox.state().records).toEqual([]);
    next.stop();
  });
});
