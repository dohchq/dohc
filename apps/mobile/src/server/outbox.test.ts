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
import { StoreError, type KeptStore } from "./keptStore";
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
const NOT_FOUND: Answer = { status: 404, body: { ok: false, code: "not_found" } };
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
const records = (disk: Disk) => disk.rows();
const onDisk = (disk: Disk, sequence: number): unknown => disk.record(sequence);
const ME = { origin: ORIGIN, userId: "u-1" };
const HERE = { origin: ORIGIN, accountId: "u-1", workspaceId: "ws-1" };

/** A record as an earlier run left it, for account u-1 in ws-1 unless `fields` says otherwise. */
function placeRecord(disk: Disk, sequence: number, fields: Record<string, unknown>) {
  const record = {
    format: 1,
    origin: ORIGIN,
    accountId: "u-1",
    workspaceId: "ws-1",
    messageId: null,
    dependsOn: null,
    target: null,
    stage: "queued",
    attempted: false,
    withheld: false,
    pendingSinceMs: null,
    result: null,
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

/** A 👍 reaction to message-x the server saved, as an earlier run left it, with operation `op-<sequence>`. */
function savedReaction(disk: Disk, sequence: number, state: "added" | "removed") {
  placeRecord(disk, sequence, {
    operationId: `op-${sequence}`,
    write: { operation: "react", args: { messageId: "message-x", emoji: "👍", state } },
    target: { kind: "thread", id: "thread-x" },
    stage: "saved",
    attempted: true,
    result: { kind: "saved", threadId: "thread-x", messageId: null },
  });
}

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
function launch(
  disk: Disk,
  server?: Server,
  options: {
    store?: KeptStore;
    sends?: boolean;
    now?: () => number;
    stalledAfterMs?: number;
    stalledRetryMs?: number;
    retryMs?: (failures: number) => number;
  } = {},
) {
  const wait = waits();
  const { store = disk.launch(), ...rest } = options;
  const outbox = createOutbox({ store, sleep: wait.sleep, ...rest });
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
const sequences = (outbox: Outbox) => outbox.state().records.map((entry) => entry.sequence);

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

const message = (id: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  threadId: "thread-1",
  authorKind: "human",
  authorName: "Maya Chen",
  body: "",
  createdAtMs: 1,
  parentMessageId: null,
  attachments: [],
  needsDecision: false,
  decisionState: null,
  options: [],
  optionDetails: [],
  chosenOption: null,
  resolvedByMessageId: null,
  reactions: [],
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
    expect(records(disk)).toEqual([1]);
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
      expect(onDisk(disk, 1)).toEqual(lands ? expect.objectContaining({ withheld: true }) : null);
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

  it("keeps a write withheld when the app closes between its insert and the commit that makes it sendable", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", path("post"), held);
    const kept = disk.launch();
    let transactions = 0;
    const closing: KeptStore = {
      ...kept,
      transaction: (body) => {
        transactions += 1;
        if (transactions < 2) return kept.transaction(body);
        disk.crash();
        return new Promise(() => undefined);
      },
    };
    const first = launch(disk, server, { store: closing });
    await ready(first.outbox);
    void first.outbox.enqueue({ workspaceId: "ws-1", write: post("Hello") });
    await vi.waitFor(() => expect(transactions).toBe(2));

    const second = launch(disk, server);
    await ready(second.outbox);
    await settled();
    expect(second.outbox.state().records).toEqual([
      expect.objectContaining({ sequence: 1, withheld: true, attempted: false }),
    ]);
    expect(requests(server, "post")).toHaveLength(0);
    second.stop();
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
    expect(records(disk)).toEqual([]);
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
    expect(onDisk(disk, 2)).toMatchObject({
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
    const { outbox, stop } = launch(disk, server);
    await ready(outbox);
    const queued = await outbox.enqueue({ workspaceId: "ws-1", write: reply("Hi") });
    await vi.waitFor(() => {
      outbox.wake();
      expect(record(outbox, 1)?.stage).toBe("saved");
    });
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

  it("calls a write stalled once the server has answered pending past the threshold, and asks it more slowly", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", path("post"), PENDING);
    let clock = 5000;
    const { outbox, stop, wait } = launch(disk, server, {
      now: () => clock,
      stalledAfterMs: 1000,
      stalledRetryMs: 7000,
      retryMs: (failures) => failures * 10,
    });
    await ready(outbox);
    await outbox.enqueue({ workspaceId: "ws-1", write: post("Hi") });
    await vi.waitFor(() => expect(wait.pending).toHaveLength(1));
    expect(wait.pending[0]?.ms).toBe(10);
    expect(record(outbox, 1)).toMatchObject({ stage: "sending", pendingSinceMs: 5000 });

    clock = 6000;
    wait.release();
    await vi.waitFor(() => expect(wait.pending).toHaveLength(1));
    expect(wait.pending[0]?.ms).toBe(7000);
    expect(record(outbox, 1)).toMatchObject({ stage: "stalled", pendingSinceMs: 5000 });
    expect(outbox.signOutCounts()).toEqual({ unsent: 0, maySend: 1 });
    stop();
  });

  it("keeps too old, already answered and missing as settled, with the text, and the published reply's own ID", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", path("post"), REFUSED("too old"));
    server.on(
      "POST",
      path("reply"),
      REFUSED("already answered", { threadId: "thread-1", winnerMessageId: "message-w" }),
    );
    server.on(
      "POST",
      path("react"),
      ops({ ok: false, refusal: "missing", reason: "Message not found" }),
    );
    const { outbox, stop } = launch(disk, server);
    await ready(outbox);
    const answer: ChatWrite = {
      operation: "reply",
      args: { threadId: "thread-1", body: "Friday", resolves: { messageId: "message-q" } },
    };
    await outbox.enqueue({ workspaceId: "ws-1", write: post("Old") });
    const answered = await outbox.enqueue({ workspaceId: "ws-1", write: answer });
    await outbox.enqueue({ workspaceId: "ws-1", write: react(), thread: "thread-x" });
    await vi.waitFor(() => expect(stages(outbox)).toEqual(["refused", "refused", "refused"]));
    expect(outbox.state().records.map((entry) => entry.result)).toEqual([
      { kind: "refused", reason: "too old", threadId: null, winnerMessageId: null },
      {
        kind: "refused",
        reason: "already answered",
        threadId: "thread-1",
        winnerMessageId: "message-w",
      },
      { kind: "missing", reason: "Message not found" },
    ]);
    // The answer's reply published, and a read can find it by its own ID, distinct from the winner.
    expect(record(outbox, 2)).toMatchObject({
      write: { args: { body: "Friday" } },
      messageId: await derivedMessageId("u-1", "ws-1", answered.operationId, answer),
    });
    expect(record(outbox, 2)?.messageId).not.toBe("message-w");
    // Its reply was sent, so Sign out doesn't call it unsent.
    expect(outbox.signOutCounts()).toEqual({ unsent: 2, maySend: 0 });
    outbox.wake();
    await settled();
    expect(server.calls).toHaveLength(3);
    stop();
  });
});

describe("why a write waits", () => {
  it("says so for the write whose request failed and the writes behind it, until an answer or Try again", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", path("reply"), "offline", { status: 503 }, SAVED("thread-1", "message-r"));
    const { outbox, wait, stop } = launch(disk, server);
    await ready(outbox);
    await outbox.enqueue({ workspaceId: "ws-1", write: reply("Hi") });
    await vi.waitFor(() => expect(wait.pending).toHaveLength(1));
    expect(record(outbox, 1)).toMatchObject({ stage: "sending", held: "offline" });
    await outbox.enqueue({ workspaceId: "ws-1", write: reply("Again") });
    expect(record(outbox, 2)).toMatchObject({ stage: "queued", held: "offline" });

    // Try again asks now, and the rows say Sending until the next answer says otherwise.
    outbox.wake(HERE);
    expect(record(outbox, 1)?.held).toBeUndefined();
    expect(record(outbox, 2)?.held).toBeUndefined();
    await vi.waitFor(() => expect(record(outbox, 1)?.held).toBe("busy"));
    wait.release();
    await vi.waitFor(() => expect(stages(outbox)).toEqual(["saved", "saved"]));
    expect(outbox.state().records.map((entry) => entry.held)).toEqual([undefined, undefined]);
    expect(onDisk(disk, 1)).not.toHaveProperty("held");
    stop();
  });

  it("shows every row of a workspace held the moment its third 404 stops it", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", path("post"), NOT_FOUND);
    server.on("POST", path("send"), held);
    const { outbox, wait, stop } = launch(disk, server);
    await ready(outbox);
    await outbox.enqueue({ workspaceId: "ws-1", write: send("In flight") });
    await outbox.enqueue({ workspaceId: "ws-1", write: post("Hi") });
    for (let i = 0; i < 2; i++) {
      await vi.waitFor(() => expect(wait.pending).toHaveLength(1));
      wait.release();
    }
    await vi.waitFor(() => expect(requests(server, "post")).toHaveLength(3));
    await vi.waitFor(() => expect(record(outbox, 1)?.held).toBe("not-found"));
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
    expect(records(disk)).toHaveLength(3);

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
    expect(records(disk)).toEqual([]);
    stop();
  });

  it("hands off every record one read shows in one kept.db commit, keeping a post a waiting reply still needs", async () => {
    const disk = keptDisk();
    for (const sequence of [1, 2, 3, 4])
      placeRecord(disk, sequence, {
        operationId: `op-${sequence}`,
        write: post(`Plan ${sequence}`),
        target: { kind: "stream", id: "group-1" },
        stage: "saved",
        attempted: true,
        messageId: `message-${sequence}`,
        result: { kind: "saved", threadId: `thread-${sequence}`, messageId: `message-${sequence}` },
      });
    // A reply waits for post 2's thread, which can't be written, so post 2 can't go yet. The posts after it still go.
    placeRecord(disk, 5, { operationId: "op-child", write: reply("Yes", null), dependsOn: "op-2" });
    savedReaction(disk, 6, "added");
    savedReaction(disk, 7, "removed");
    disk.failWrites = /INSERT/;
    const kept = disk.launch();
    let deleting = 0;
    const store: KeptStore = {
      ...kept,
      transaction: (body) =>
        kept.transaction((sql) => {
          let deletes = false;
          return body({
            run: (source, params) => {
              if (source.startsWith("DELETE")) deletes = true;
              return sql.run(source, params);
            },
            all: (source, params) => sql.all(source, params),
          }).finally(() => {
            if (deletes) deleting += 1;
          });
        }),
    };
    const server = testServer();
    server.on("POST", path("reply"), held);
    const { outbox, wait, stop } = launch(disk, server, { store });
    await ready(outbox);
    await vi.waitFor(() => expect(wait.pending).toHaveLength(1));

    outbox.handoff(
      ME,
      "ws-1",
      [1, 2, 3, 4, "x"].map((n) => message(`message-${n}`)),
    );
    await vi.waitFor(() => expect(records(disk)).toEqual([2, 5]));
    expect(sequences(outbox)).toEqual([2, 5]);
    expect(deleting).toBe(1);
    stop();
  });

  it("keeps both records when their delete fails or the app closes during it, and deletes both once it can", async () => {
    const disk = keptDisk();
    savedReaction(disk, 1, "added");
    savedReaction(disk, 2, "removed");
    const first = launch(disk, testServer());
    await ready(first.outbox);
    disk.failWrites = /DELETE/;
    first.outbox.handoff(ME, "ws-1", [message("message-x")]);
    await settled();
    expect(sequences(first.outbox)).toEqual([1, 2]);
    expect(records(disk)).toEqual([1, 2]);
    disk.failWrites = null;
    disk.holdCommits();
    first.outbox.handoff(ME, "ws-1", [message("message-x")]);
    await vi.waitFor(() => expect(disk.waiting()).toBe(1));
    disk.crash();

    const relaunch = launch(disk);
    await ready(relaunch.outbox);
    expect(sequences(relaunch.outbox)).toEqual([1, 2]);
    relaunch.outbox.handoff(ME, "ws-1", [message("message-x")]);
    await vi.waitFor(() => expect(records(disk)).toEqual([]));
    expect(relaunch.outbox.state().records).toEqual([]);
    relaunch.stop();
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
    expect(records(disk)).toEqual([1]);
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
    expect(records(disk)).toEqual([1, 3]);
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
});

describe("a Sign out that failed", () => {
  it("deletes on Try again the rows of the account it was for, and of the account that signed in since", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", path("post"), held);
    placeRecord(disk, 1, {
      operationId: "op-b",
      accountId: "u-2",
      write: post("Kept by B"),
      target: { kind: "stream", id: "group-1" },
    });
    const { outbox, account, stop } = launch(disk, server);
    await ready(outbox);
    await outbox.enqueue({ workspaceId: "ws-1", write: post("From A") });
    disk.failWrites = /DELETE/;
    await expect(account.signOut()).rejects.toEqual(new OutboxError("not-deleted"));
    // B's sign-in, already under way, finishes while A's delete has failed.
    account.signIn(server, "u-2");
    await ready(outbox);
    expect(outbox.state().deletion).toBe("failed");
    disk.failWrites = null;

    await account.signOut();
    expect(records(disk)).toEqual([]);
    expect(outbox.state().deletion).toBe("none");
    expect(requests(server, "post")).not.toContainEqual(
      expect.objectContaining({ operationId: "op-b" }),
    );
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
    expect(records(disk)).toEqual([]);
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
    expect(records(disk)).toEqual([]);
    expect(outbox.state()).toMatchObject({ status: "ready", records: [] });
  });

  it.each([false, true])(
    "fails when its delete's commit fails (landed: %s), staying signed in, and holds the outbox until a Sign out finishes",
    async (lands) => {
      const disk = keptDisk();
      const server = testServer();
      server.on("POST", path("post"), held);
      const { outbox, account, stop } = launch(disk, server);
      await ready(outbox);
      await outbox.enqueue({ workspaceId: "ws-1", write: post("Hello") });
      await vi.waitFor(() => expect(requests(server, "post")).toHaveLength(1));

      disk.failCommits = { match: /DELETE/, lands };
      await expect(account.signOut()).rejects.toEqual(new OutboxError("not-deleted"));
      expect(account.state().status).toBe("signed-in");
      await ready(outbox);
      // The rows are read again: a commit that landed deleted them.
      expect(outbox.state()).toMatchObject({ deletion: "failed" });
      expect(sequences(outbox)).toEqual(lands ? [] : [1]);
      expect(records(disk)).toEqual(lands ? [] : [1]);
      expect(outbox.signOutCounts()).toBeNull();
      outbox.wake();
      await settled();
      await expect(outbox.enqueue({ workspaceId: "ws-1", write: post("No") })).rejects.toEqual(
        new OutboxError("closed"),
      );
      expect(requests(server, "post")).toHaveLength(1);

      disk.failCommits = null;
      await account.signOut();
      expect(account.state().status).toBe("signed-out");
      expect(records(disk)).toEqual([]);
      expect(outbox.state()).toMatchObject({ status: "ready", deletion: "none", records: [] });
      expect(requests(server, "post")).toHaveLength(1);
      stop();
    },
  );
});

describe("recovery", () => {
  it("keeps rows it can't read, and never deletes them on its own", async () => {
    const disk = keptDisk();
    placeRow(disk, 3, "{ broken");
    placeRow(disk, 4, "{}");
    const server = testServer();
    server.on("POST", path("post"), held);
    const first = launch(disk, server);
    await ready(first.outbox);
    expect(first.outbox.state()).toMatchObject({
      records: [],
      unreadable: [expect.any(String), expect.any(String)],
    });
    const queued = await first.outbox.enqueue({ workspaceId: "ws-1", write: post("After") });
    expect(queued.sequence).toBe(5);
    first.stop();

    const second = launch(disk, server);
    await ready(second.outbox);
    expect(second.outbox.state().unreadable).toHaveLength(2);
    expect(records(disk)).toEqual([3, 4, 5]);
    second.stop();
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
    expect(records(disk)).toEqual([]);
    first.outbox.wake();
    await settled();
    expect(first.outbox.state().records).toEqual([]);
    expect(records(disk)).toEqual([]);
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

  it("reports a delete that fails, and keeps the record shown and withheld, so neither its sender nor a relaunch sends it", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", path("post"), held);
    const first = launch(disk, server);
    await ready(first.outbox);
    const queued = await first.outbox.enqueue({ workspaceId: "ws-1", write: post("Hello") });
    await vi.waitFor(() => expect(requests(server, "post")).toHaveLength(1));

    disk.failWrites = /DELETE/;
    const error = await first.outbox
      .discard({ kind: "record", operationId: queued.operationId })
      .catch((reason: unknown) => reason);
    expect(error instanceof StoreError && error.kind).toBe("failed");
    expect(record(first.outbox, 1)).toMatchObject({
      operationId: queued.operationId,
      stage: "sending",
      attempted: true,
      withheld: true,
    });
    expect(onDisk(disk, 1)).toMatchObject({ withheld: true });
    // Its request may have reached the server.
    expect(first.outbox.signOutCounts()).toEqual({ unsent: 0, maySend: 1 });
    first.outbox.wake();
    await settled();
    expect(requests(server, "post")).toHaveLength(1);
    disk.crash();
    disk.failWrites = null;

    const second = launch(disk, server);
    await ready(second.outbox);
    await settled();
    expect(record(second.outbox, 1)).toMatchObject({
      operationId: queued.operationId,
      withheld: true,
    });
    expect(requests(server, "post")).toHaveLength(1);
    await second.outbox.discard({ kind: "record", operationId: queued.operationId });
    expect(second.outbox.state().records).toEqual([]);
    expect(records(disk)).toEqual([]);
    second.stop();
  });

  it("refuses to delete a post a waiting reply needs, keeping both and still sending the post, and deletes it once the reply is gone", async () => {
    const disk = keptDisk();
    const server = testServer();
    const posts = answerLater(server, "post");
    server.on("POST", path("reply"), held);
    const { outbox, stop } = launch(disk, server);
    await ready(outbox);
    const parent = await outbox.enqueue({ workspaceId: "ws-1", write: post("Plans") });
    const child = await outbox.enqueue({
      workspaceId: "ws-1",
      write: reply("Me too", null),
      dependsOn: parent.operationId,
    });
    await vi.waitFor(() => expect(posts).toHaveLength(1));

    await expect(
      outbox.discard({ kind: "record", operationId: parent.operationId }),
    ).rejects.toEqual(new OutboxError("has-dependents"));
    expect(stages(outbox)).toEqual(["sending", "queued"]);
    expect(record(outbox, 1)?.withheld).toBe(false);
    expect(server.calls[0]?.signal.aborted).toBe(false);
    expect(records(disk)).toHaveLength(2);

    await outbox.discard({ kind: "record", operationId: child.operationId });
    await outbox.discard({ kind: "record", operationId: parent.operationId });
    expect(outbox.state().records).toEqual([]);
    expect(records(disk)).toEqual([]);
    expect(requests(server, "reply")).toHaveLength(0);
    stop();
  });

  it("never deletes another account's record, or a record with no account signed in", async () => {
    const disk = keptDisk();
    placeRecord(disk, 1, {
      operationId: "op-1",
      write: post("From u-1"),
      target: { kind: "stream", id: "group-1" },
    });
    const server = testServer();
    server.on("POST", path("post"), held);
    const { outbox, account, stop } = launch(disk);
    await ready(outbox);
    const mine = { kind: "record", operationId: "op-1" } as const;
    await expect(outbox.discard(mine)).rejects.toEqual(new OutboxError("closed"));
    account.signIn(server, "u-2");
    await expect(outbox.discard(mine)).rejects.toEqual(new OutboxError("invalid"));
    // The same account, on another server.
    account.signIn(testServer("https://other.example.com"), "u-1");
    await expect(outbox.discard(mine)).rejects.toEqual(new OutboxError("invalid"));
    expect(record(outbox, 1)).toMatchObject({
      operationId: "op-1",
      stage: "queued",
      withheld: false,
    });
    expect(records(disk)).toEqual([1]);

    account.signIn(server);
    await outbox.discard(mine);
    expect(outbox.state().records).toEqual([]);
    expect(records(disk)).toEqual([]);
    stop();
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

  it("deletes the account's rows in one commit, then the token", async () => {
    const disk = keptDisk();
    const server = testServer();
    const tokens = memoryStore(SIGNED_IN);
    let atClear: number[] | null = null;
    const store: SignInStore = {
      load: () => tokens.store.load(),
      save: (next) => tokens.store.save(next),
      clear: async () => {
        atClear = records(disk);
        await tokens.store.clear();
      },
    };
    const first = await signedInWithRecord(disk, server, store);
    expect(records(disk)).toEqual([1]);
    await first.account.signOut();
    expect(atClear).toEqual([]);
    expect(tokens.current()).toBeNull();
    expect(records(disk)).toEqual([]);
    first.stop();

    const next = launchReal(disk, server, tokens.store);
    await next.account.restore();
    await ready(next.outbox);
    expect(next.account.state().status).toBe("signed-out");
    expect(next.outbox.state().records).toEqual([]);
    next.stop();
  });

  it("fails at its commit, keeping the sign-in, the token and the rows, and holding the outbox", async () => {
    const disk = keptDisk();
    const server = testServer();
    const tokens = memoryStore(SIGNED_IN);
    const first = await signedInWithRecord(disk, server, tokens.store);
    disk.failCommits = { match: /DELETE/, lands: false };
    const error = await first.account.signOut().catch((reason: unknown) => reason);
    expect(error instanceof OutboxError && error.kind).toBe("not-deleted");
    expect(first.account.state().status).toBe("signed-in");
    expect(tokens.current()).toEqual(SIGNED_IN);
    expect(records(disk)).toEqual([1]);
    await ready(first.outbox);
    expect(first.outbox.state()).toMatchObject({
      records: [expect.objectContaining({ sequence: 1 })],
      deletion: "failed",
    });
    expect(first.outbox.signOutCounts()).toBeNull();
    await expect(first.outbox.enqueue({ workspaceId: "ws-1", write: post("No") })).rejects.toEqual(
      new OutboxError("closed"),
    );
    first.outbox.wake();
    await settled();
    expect(requests(server, "post")).toHaveLength(1);

    // Try again, once the commit works.
    disk.failCommits = null;
    await first.account.signOut();
    expect(first.account.state().status).toBe("signed-out");
    expect(tokens.current()).toBeNull();
    expect(records(disk)).toEqual([]);
    first.stop();
  });

  it("finishes Sign out at the next launch when the app closes after the delete's commit and before the token goes", async () => {
    const disk = keptDisk();
    const server = testServer();
    const tokens = memoryStore(SIGNED_IN);
    const gate = deferred<void>();
    const store: SignInStore = {
      load: () => tokens.store.load(),
      save: (next) => tokens.store.save(next),
      clear: async () => {
        await gate.promise;
        await tokens.store.clear();
      },
    };
    const first = await signedInWithRecord(disk, server, store);
    void first.account.signOut();
    await vi.waitFor(() => expect(first.account.state().status).toBe("signed-out"));
    expect(records(disk)).toEqual([]);
    expect(tokens.current()).toEqual(SIGNED_IN);
    disk.crash();

    const second = launchReal(disk, server, tokens.store);
    await second.account.restore();
    expect(second.account.state()).toMatchObject({
      status: "signed-out",
      pendingSignOut: "running",
    });
    await vi.waitFor(() => expect(tokens.current()).toBeNull());
    await ready(second.outbox);
    expect(records(disk)).toEqual([]);
    expect(requests(server, "post")).toHaveLength(1);
    second.stop();
  });
});

describe("fault schedules", () => {
  it("enqueues file comments on the file lane, retries across relaunch, and settles saved or file-changed refusals", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on(
      "POST",
      path("comment"),
      "offline",
      SAVED("thread-file-1", "message-file-1"),
      REFUSED("This file changed or was replaced"),
    );
    const first = launch(disk, server);
    await ready(first.outbox);
    const firstComment = await first.outbox.enqueue({
      workspaceId: "ws-1",
      write: {
        operation: "comment",
        args: { path: "docs/plan.md", expectedObjectId: "obj-plan", body: "First comment" },
      },
    });
    const secondComment = await first.outbox.enqueue({
      workspaceId: "ws-1",
      write: {
        operation: "comment",
        args: { path: "docs/plan.md", expectedObjectId: "obj-plan", body: "Second comment" },
      },
    });
    await vi.waitFor(() => expect(requests(server, "comment")).toHaveLength(1));
    expect(requests(server, "comment")[0]).toEqual({
      operationId: firstComment.operationId,
      path: "docs/plan.md",
      expectedObjectId: "obj-plan",
      body: "First comment",
    });
    first.stop();

    const second = launch(disk, server);
    await ready(second.outbox);
    await vi.waitFor(() =>
      expect(record(second.outbox, firstComment.sequence)?.stage).toBe("saved"),
    );
    await vi.waitFor(() =>
      expect(record(second.outbox, secondComment.sequence)?.stage).toBe("refused"),
    );
    expect(record(second.outbox, secondComment.sequence)?.result).toEqual({
      kind: "refused",
      reason: "This file changed or was replaced",
      threadId: null,
      winnerMessageId: null,
    });
    second.outbox.handoffThreads(ME, "ws-1", ["thread-file-1"]);
    await vi.waitFor(() =>
      expect(second.outbox.state().records.map((r) => r.operationId)).toEqual([
        secondComment.operationId,
      ]),
    );
    second.stop();
  });
});
