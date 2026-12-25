import { afterEach, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { AgentChatClient } from "./agentChatClient";
import { MAX_WAIT_TIMEOUT_MS, serveRemoteMcp } from "./remoteMcp";

const origin = "https://share.example.test";
const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

const metadata = {
  ok: true,
  subjectName: "Team",
  access: "view",
  effectiveSelector: { versionId: null, paths: [], access: "view" },
  lastSettledKnown: true,
  lastSettledAtMs: 1,
  channel: { channelWireId: "wire-team", access: "read-write" },
};
const message = (relaySeq: number, fields: Record<string, unknown> = {}) => ({
  relaySeq,
  messageId: `message-${String(relaySeq)}`,
  threadId: "thread-team",
  authorDisplayName: "Ada",
  authorKind: "human",
  linkAgent: false,
  authorOwnerDisplayName: null,
  createdAtMs: 1_000,
  body: "hello",
  bodyTooLarge: false,
  ...fields,
});

type WaitCall = { input: Parameters<AgentChatClient["wait"]>[0]; signal: AbortSignal };

function fixture(answer: (call: WaitCall) => Response) {
  const waits: WaitCall[] = [];
  const agentChat: AgentChatClient = {
    post: async () => new Response(null, { status: 404 }),
    wait: async (input, signal) => {
      const call = { input, signal };
      waits.push(call);
      return answer(call);
    },
  };
  async function serve(request: Request): Promise<Response> {
    const result = await serveRemoteMcp(request, {
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + 35_000,
      admitLargeBody: () => null,
      request: async (path) =>
        path === "/api/view/meta" ? Response.json(metadata) : new Response(null, { status: 404 }),
      agentChat,
    });
    return new Response(result.body, { status: result.status, headers: result.headers });
  }
  async function connect() {
    const client = new Client({ name: "test-agent", version: "1" });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${origin}/mcp/s/${"A".repeat(43)}`), {
        fetch: async (input, init) => serve(new Request(input, init)),
      }),
    );
    return client;
  }
  return { waits, connect };
}

const structured = (result: unknown) =>
  (result as { structuredContent?: Record<string, unknown> }).structuredContent;
const textOf = (result: unknown) =>
  (result as { content: Array<{ text: string }> }).content[0]!.text;

it("returns messages with an opaque cursor that resumes from where the relay stopped", async () => {
  const f = fixture(({ input }) =>
    Response.json({
      ok: true,
      group: { channelWireId: "wire-team", name: "Team" },
      mention: "@Helper",
      messages:
        input.cursor === undefined
          ? [message(41, { linkAgent: true, authorKind: "link", authorDisplayName: "Helper" })]
          : [],
      cursor: input.cursor === undefined ? 41 : 57,
    }),
  );
  const client = await f.connect();
  const first = structured(
    await client.callTool({ name: "dohc_wait_for_messages", arguments: { thread: "thread-team" } }),
  )!;
  expect(first.messages).toEqual([
    {
      threadId: "thread-team",
      messageId: "message-41",
      group: { id: "wire-team", name: "Team", kind: "group" },
      author: { kind: "link", displayName: "Helper", linkAgent: true },
      createdAtMs: 1_000,
      text: "hello",
    },
  ]);
  expect(first.mention).toBe("@Helper");
  expect(typeof first.cursor).toBe("string");

  const second = structured(
    await client.callTool({
      name: "dohc_wait_for_messages",
      arguments: { thread: "thread-team", cursor: first.cursor },
    }),
  )!;
  expect(second.messages).toEqual([]);
  expect(f.waits.map((call) => call.input)).toEqual([
    { threadId: "thread-team", timeoutMs: MAX_WAIT_TIMEOUT_MS },
    { threadId: "thread-team", cursor: 41, timeoutMs: MAX_WAIT_TIMEOUT_MS },
  ]);
  expect(second.cursor).not.toBe(first.cursor);

  for (const args of [
    { cursor: first.cursor },
    { cursor: first.cursor, thread: "thread-other" },
    { cursor: "not-a-cursor" },
  ]) {
    const refused = await client.callTool({ name: "dohc_wait_for_messages", arguments: args });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("cursor");
  }
  expect(f.waits).toHaveLength(2);
});
