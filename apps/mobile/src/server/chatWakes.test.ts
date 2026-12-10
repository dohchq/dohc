import { describe, expect, it } from "vitest";
import { readChatContext, readConversationWakes, readWakeChanges, retryWake } from "./chatWakes";
import { createServerClient } from "./client";
import { deferred, testServer, type Answer } from "./testServer";
import { readStreamLanes } from "./workspaceReads";

// The phone reads a conversation's wakes from the server's context, and the account's wake changes, each checked against
// the relay's contract before it keeps any of it. A thread's pages are followed to its first message.

const wake = (sequence: number, fields: Record<string, unknown> = {}) => ({
  wakeId: `wake-${String(sequence).padStart(32, "0")}`,
  messageId: "m-1",
  threadId: "thread-1",
  generation: 1,
  state: "waiting",
  winnerLabel: null,
  agentName: "Nova",
  canRetry: false,
  ...fields,
});

const stream = { kind: "stream", groupId: "g-1", groupKind: "group", canPost: true, canSend: true };
const thread = (nextBefore: number | null) => ({
  kind: "thread",
  threadId: "thread-1",
  groupKind: "group",
  nextBefore,
});
const context = (conversation: unknown, wakes: unknown[] = [], wakeCursor: unknown = "7") => ({
  ok: true,
  conversation,
  mentions: [],
  wakes,
  wakeCursor,
});
const answered = (result: unknown) => ({
  status: 200,
  body: { ok: true, result, cursor: "0.1.1" },
});

function serve() {
  const server = testServer();
  const client = createServerClient({
    origin: server.origin,
    token: "tok",
    fetch: server.fetch,
    signal: new AbortController().signal,
  });
  return { server, client };
}

const signal = new AbortController().signal;
const CONTEXT = "/sync/w1/ops/chatContext";

describe("readChatContext", () => {
  it("reads a stream's wakes, keeping each target of a message apart, a missing name included", async () => {
    const { server, client } = serve();
    const wakes = [
      wake(1),
      wake(2, { state: "claimed", winnerLabel: "Ice's Mac", agentName: null }),
      wake(3, { messageId: "m-2", threadId: "thread-2", state: "unclaimed", canRetry: true }),
    ];
    server.on("POST", CONTEXT, answered(context(stream, wakes)));
    const page = await readChatContext(client, "w1", { kind: "stream", groupId: "g-1" }, signal);
    expect(server.calls[0]?.body).toEqual({ group: "g-1" });
    expect(page).toEqual({
      kind: "context",
      mentions: [],
      wakes,
      wakeCursor: "7",
      nextBefore: null,
    });
  });

  it("rejects a thread page with another thread's wake, and an older page that doesn't start earlier", async () => {
    const { server, client } = serve();
    const target = { kind: "thread", threadId: "thread-1" } as const;
    server.on(
      "POST",
      CONTEXT,
      answered(context(thread(null), [wake(1, { threadId: "thread-2" })])),
    );
    await expect(readChatContext(client, "w1", target, signal)).rejects.toMatchObject({
      problem: "invalid",
    });
    server.on("POST", CONTEXT, answered(context(thread(120))));
    await expect(readChatContext(client, "w1", target, signal, 120)).rejects.toMatchObject({
      problem: "invalid",
    });
  });

  it("coalesces an in-flight stream chatContext shared by lanes and wakes, and keeps it alive if one caller aborts", async () => {
    const { server, client } = serve();
    const pending = deferred<Answer>();
    server.on("POST", CONTEXT, () => pending.promise);
    const lanesAbort = new AbortController();
    const wakesAbort = new AbortController();

    const lanesPromise = readStreamLanes(client, "w1", "g-1", lanesAbort.signal);
    const wakesPromise = readChatContext(
      client,
      "w1",
      { kind: "stream", groupId: "g-1" },
      wakesAbort.signal,
    );
    expect(server.calls).toHaveLength(1);

    // Aborting the lanes caller rejects only lanes, leaving the shared HTTP request running for wakes.
    lanesAbort.abort();
    await expect(lanesPromise).rejects.toMatchObject({ problem: "cancelled" });
    expect(server.calls[0]?.signal.aborted).toBe(false);

    pending.resolve(answered(context(stream, [wake(1)], "7")));
    await expect(wakesPromise).resolves.toMatchObject({ kind: "context", wakeCursor: "7" });
    expect(server.calls).toHaveLength(1);
  });
});

describe("readConversationWakes", () => {
  it("keeps at most 256 candidates across pages", async () => {
    const { server, client } = serve();
    const people = (from: number) =>
      Array.from({ length: 200 }, (_, index) => ({
        kind: "person",
        handle: `p${from + index}`,
        label: `P ${from + index}`,
      }));
    server.on("POST", CONTEXT, (call) =>
      (call.body as { before?: number }).before === undefined
        ? answered({ ...context(thread(10)), mentions: people(0) })
        : answered({ ...context(thread(null)), mentions: people(200) }),
    );
    const read = await readConversationWakes(
      client,
      "w1",
      { kind: "thread", threadId: "thread-1" },
      signal,
    );
    expect("mentions" in read && read.mentions.map((row) => row.handle)).toEqual(
      Array.from({ length: 256 }, (_, index) => `p${index}`),
    );
  });
});

describe("readWakeChanges", () => {
  const PATH = "/sync/w1/ops/wakeChanges?since=7&hold=25000";

  it("rejects an answer outside the contract", async () => {
    const { server, client } = serve();
    server.on("GET", PATH, { status: 200, body: { ok: true, cursor: "0.1.1", threads: [] } });
    await expect(
      readWakeChanges(client, "w1", "7", { holdMs: 25_000, signal }),
    ).rejects.toMatchObject({ problem: "invalid" });
  });
});

/** A generation as the retry route answers it. */
const view = (fields: Record<string, unknown> = {}) => ({
  wakeId: `wake-${"2".padStart(32, "0")}`,
  workspaceId: "w1",
  messageId: "m-1",
  threadId: "thread-1",
  generation: 2,
  state: "waiting",
  prerequisiteMessageId: null,
  winnerLabel: null,
  ...fields,
});

describe("retryWake", () => {
  const RETRY = "/sync/w1/ops/retryWake";
  const send = (client: ReturnType<typeof serve>["client"]) =>
    retryWake(client, "w1", "op-1", wake(1).wakeId, signal);

  it("answers a refusal and a wake the server doesn't have", async () => {
    const { server, client } = serve();
    server.on(
      "POST",
      RETRY,
      answered({ ok: false, refusal: "refused", reason: "Couldn't send" }),
      answered({ ok: false, refusal: "refused", reason: "too old" }),
      answered({ ok: false, refusal: "missing", reason: "no such wake" }),
    );
    await expect(send(client)).resolves.toEqual({ kind: "refused" });
    await expect(send(client)).resolves.toEqual({ kind: "refused" });
    await expect(send(client)).resolves.toEqual({ kind: "missing" });
  });

  it("rejects an answer without a cursor", async () => {
    const { server, client } = serve();
    server.on("POST", RETRY, {
      status: 200,
      body: { ok: true, result: { ok: true, wake: view() } },
    });
    await expect(send(client)).rejects.toMatchObject({ problem: "invalid" });
  });
});

// The phone checks these answers by hand, so the app doesn't carry zod. These hold the hand checks to the contract's.
