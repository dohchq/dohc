import { PHONE_READS } from "@dohc/workspace-contracts/phone-reads";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createServerClient } from "./client";
import { testServer } from "./testServer";
import {
  markThreadRead,
  readStream,
  readStreamLanes,
  THREAD_FORMAT,
  ThreadOrMissing,
} from "./workspaceReads";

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

function serveOps(name: string, result: unknown) {
  const server = testServer();
  server.on("POST", "/sync/ws-a/ops/" + name, answered(result));
  return {
    server,
    client: createServerClient({
      origin: server.origin,
      token: "tok",
      fetch: server.fetch,
      signal: new AbortController().signal,
    }),
  };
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
    const read = await readStream(
      serveOps("chat", other).client,
      "ws-a",
      "channel-2",
      new AbortController().signal,
    );
    expect(read.value).toEqual({ kind: "missing" });
  });
});

describe("a saved thread", () => {
  it("is read whole again by a build that keeps other fields of a message", () => {
    // Its tags would tell the server this phone has messages that lack a field added since. When a field changes here,
    // raise THREAD_FORMAT, then update both.
    const fields = (schema: z.ZodType) => {
      const found = new Set<string>();
      JSON.stringify(
        z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }),
        (key, value) => {
          if (key === "properties") for (const name of Object.keys(value)) found.add(name);
          return value;
        },
      );
      return [...found].sort().join(" ");
    };
    expect([THREAD_FORMAT, fields(PHONE_READS.chatThread), fields(ThreadOrMissing)]).toEqual([
      1,
      "atMs attachmentId attachments authorDisplayName authorId authorKind authorReported authorUserId blocks body chosenOption createdAtMs decisionState deletedAtMs emoji id messages model needsDecision objectId ok optionDetails options parentMessageId pathHint product reactions refusal resolvedByMessageId size tags thread threadId title version",
      "atMs attachmentId attachments authorId authorKind authorName authorReported authorUserId blocks body chosenOption createdAtMs decisionState deletedAtMs emoji format id kind messages model needsDecision objectId optionDetails options parentMessageId pathHint product reactions resolvedByMessageId size tags threadId title total version",
    ]);
  });
});

describe("the account's unread state", () => {
  const signal = new AbortController().signal;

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

it("sends a chat's shared context in the turn of its newest reader, and not at all once none wants it", async () => {
  const { server, client } = serveOps("chatContext", {});
  const hung = () => new Promise<never>(() => {});
  server.on("POST", "/sync/ws-a/ops/chat", hung);
  server.on("POST", "/sync/ws-a/ops/chatContext", hung);
  const { signal } = new AbortController();
  const stream = (group: string, order: number) =>
    void readStream(client, "ws-a", group, signal, { order }).catch(() => {});
  const sent = () => server.calls.map(({ body }) => (body as { group: string }).group);
  for (let n = 0; n < 4; n += 1) stream(`held-${n}`, 1);
  await vi.waitFor(() => expect(sent()).toHaveLength(4));
  let wanted = true;
  const lanes = (group: string, order: number) =>
    readStreamLanes(client, "ws-a", group, signal, { order, stillWanted: () => wanted });
  void lanes("shared", 2).catch(() => {});
  for (let n = 0; n < 3; n += 1) stream(`under-${n}`, 3);
  void lanes("shared", 4).catch(() => {});
  await vi.waitFor(() => expect(sent()).toHaveLength(8));
  expect(sent()[4]).toBe("shared");
  const unwanted = lanes("left", 5);
  wanted = false;
  await expect(unwanted).rejects.toMatchObject({ problem: "cancelled" });
  expect(sent()).not.toContain("left");
});

describe("a stream's lanes", () => {
  const signal = new AbortController().signal;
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
  });

  it("takes a hidden or missing chat as missing, and rejects another stream's answer", async () => {
    const missing = serveOps("chatContext", {
      ok: false,
      refusal: "missing",
      reason: "chat not found",
    });
    await expect(readStreamLanes(missing.client, "ws-a", "channel-1", signal)).resolves.toEqual({
      value: { kind: "missing" },
      cursor: "0.1.1",
    });
    for (const wrong of [{ groupId: "channel-2" }, { canSend: "yes" }, { kind: "thread" }]) {
      const { client } = serveOps("chatContext", context(wrong));
      await expect(readStreamLanes(client, "ws-a", "channel-1", signal)).rejects.toMatchObject({
        problem: "invalid",
      });
    }
  });
});
