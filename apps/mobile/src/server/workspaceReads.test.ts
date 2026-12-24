import { describe, expect, it } from "vitest";
import { createServerClient } from "./client";
import { testServer } from "./testServer";
import { markThreadRead, readStream, readStreamLanes } from "./workspaceReads";

const answered = (result: unknown) => ({
  status: 200,
  body: { ok: true, result, cursor: "0.1.1" },
});

const message = {
  id: "message-1",
  threadId: "thread-1",
  authorKind: "human",
  authorDisplayName: "Maya Chen",
  body: "Alfama",
  createdAtMs: 5,
  attachments: [],
  needsDecision: false,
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
    const other = stream(message);
    other.stream.group.name = "channel-2";
    const read = await readStream(serve(other), "ws-a", "channel-2", new AbortController().signal);
    expect(read.value).toEqual({ kind: "missing" });
  });
});

describe("the account's unread state", () => {
  const signal = new AbortController().signal;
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
