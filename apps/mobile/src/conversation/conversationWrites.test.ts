import { describe, expect, it, vi } from "vitest";
import { launch, READY, ops } from "./testOutbox";
import type { ChatWrite } from "../server/chatWrites";
import { OutboxError, type Outbox } from "../server/outbox";
import { keptDisk } from "../server/testKeptDisk";
import { deferred, testServer } from "../server/testServer";
import {
  blockedBy,
  createConversationWrites,
  createWriteScope,
  replyWrite,
  type WriteActivation,
  type WriteOutbox,
} from "./conversationWrites";

type Server = ReturnType<typeof testServer>;

const SAVED = ops({ ok: true, state: "saved", threadId: "thread-s" });
const send = (body: string): ChatWrite => ({
  operation: "send",
  args: { streamId: "group-1", body },
});
const requests = (server: Server, operation: string) =>
  server.calls
    .filter((call) => call.path === `/sync/ws-1/ops/${operation}`)
    .map((call) => call.body);

/** An outbox that records what it was asked. */
function fakeOutbox() {
  const asked: string[] = [];
  const outbox: WriteOutbox = {
    state: () => READY,
    subscribe: () => () => undefined,
    enqueue: () => {
      asked.push("enqueue");
      return Promise.reject(new Error("unexpected"));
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
const ready = (outbox: Outbox) => vi.waitFor(() => expect(outbox.state().status).toBe("ready"));

describe("blockedBy", () => {
  it("holds every write while a Sign out's delete has failed, whatever the read says", () => {
    expect(blockedBy({ ...READY, deletion: "failed" })).toBe("deleting");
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
    const writes = createConversationWrites({ outbox, isCurrent: () => true });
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
    const writes = createConversationWrites({ outbox, isCurrent: () => true });
    expect(await writes.submit("ws-1", send("Lost"))).toEqual({ kind: "not-kept" });
    expect(outbox.state().records).toEqual([]);
  });
});

describe("a write scope", () => {
  /** A controller for `activation`, as the screen makes one. */
  const controller = (
    outbox: WriteOutbox,
    scope: ReturnType<typeof createWriteScope>,
    activation: WriteActivation,
  ) => createConversationWrites({ outbox, isCurrent: () => scope.shows(activation) });

  it("stops a controller made for another chat in the same store", async () => {
    const { outbox, asked } = fakeOutbox();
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

describe("a reply's write", () => {
  it("is sent in the thread the outbox post or send names once it's saved", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", "/sync/ws-1/ops/send", SAVED);
    server.on("POST", "/sync/ws-1/ops/reply", SAVED);
    const outbox = launch(disk, server);
    await ready(outbox);
    const writes = createConversationWrites({ outbox, isCurrent: () => true });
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
    const writes = createConversationWrites({ outbox, isCurrent: () => true });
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
