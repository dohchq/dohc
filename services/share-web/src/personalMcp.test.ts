import { afterEach, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { PersonalAgentAction, PersonalAgentClient } from "./personalAgentClient";
import { PERSONAL_SIGN_IN_UNAVAILABLE, servePersonalMcp } from "./personalMcp";

const origin = "https://share.example.test";
const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

const TEXT_SHA = "a".repeat(64),
  BINARY_SHA = "b".repeat(64);
const REACH = {
  ok: true,
  agent: { agentId: "p-aaaaaaaaaaaaaaaaaaaaaaaaaa", name: "Trip helper", handle: "Triphelper" },
  workspaces: [
    {
      workspaceId: "trip",
      name: "Trip",
      level: "comment",
      role: "owner",
      dmChannelWireId: "wire-dm",
    },
    // One its person joined: no DM there.
    {
      workspaceId: "fundraiser",
      name: "Fundraiser",
      level: "view",
      role: "member",
      dmChannelWireId: null,
    },
  ],
};
const GROUPS = [
  { channelWireId: "wire-planning", name: "Planning", purpose: "Where we go" },
  { channelWireId: "wire-food", name: "Food", purpose: null },
];
const FILES = [
  { path: "docs/plan.md", blobSha256: TEXT_SHA, contentKind: "text" },
  { path: "photo.png", blobSha256: BINARY_SHA, contentKind: "binary" },
];
const RELAY_CURSOR = {
  v: 1,
  agentId: "p-aaaaaaaaaaaaaaaaaaaaaaaaaa",
  seqs: { trip: 9, fundraiser: 4 },
  turn: null,
};
const message = (relaySeq: number, fields: Record<string, unknown> = {}) => ({
  relaySeq,
  messageId: `message-${String(relaySeq)}`,
  threadId: "thread-plan",
  authorDisplayName: "Ada",
  authorKind: "human",
  linkAgent: false,
  authorOwnerDisplayName: null,
  createdAtMs: 1_000,
  body: "hello",
  bodyTooLarge: false,
  ...fields,
});
const posted = (relaySeq: number) =>
  message(relaySeq, {
    authorDisplayName: "Trip helper",
    authorKind: "agent",
    authorOwnerDisplayName: "Ada",
    body: "done",
  });

type Call = { action: PersonalAgentAction; body: Record<string, unknown> };
// The Comment threads, by the path each file has or last had. docs/gone.md was deleted.
const THREAD_FILES: Readonly<Record<string, string>> = {
  "thread-plan": "docs/plan.md",
  "thread-gone": "docs/gone.md",
};

function relay({ action, body }: Call): Response {
  if (action === "files") return Response.json({ ok: true, files: FILES, truncated: false });
  if (action === "groups")
    return Response.json({ ok: true, workspaceId: body.workspaceId, groups: GROUPS });
  if (action === "blob") {
    if (body.sha256 === TEXT_SHA) return new Response("# Plan");
    if (body.sha256 === BINARY_SHA) return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    return Response.json({ ok: false, code: "not_found", error: "not found" }, { status: 404 });
  }
  if (action === "file") {
    const kind = (contentKind: string) => ({ headers: { "x-dohc-content-kind": contentKind } });
    if (body.path === "docs/later.md") return new Response("# Later", kind("text"));
    if (body.path === "photo.png")
      return new Response(new Uint8Array([0x89, 0x50]), kind("binary"));
    if (body.path === "secret/plan.md")
      return Response.json(
        { ok: false, code: "personal_agent_out_of_reach", error: "out of reach" },
        { status: 403 },
      );
    return Response.json({ ok: false, code: "not_found", error: "not found" }, { status: 404 });
  }
  if (action === "chat") return Response.json({ ok: true, messages: [message(3)], olderCursor: 2 });
  if (action === "discussion") {
    return Response.json(
      typeof body.threadId === "string"
        ? {
            ok: true,
            workspaceId: body.workspaceId,
            threadId: body.threadId,
            filePath: THREAD_FILES[body.threadId],
            messages: [message(5, { threadId: body.threadId })],
            olderCursor: 4,
          }
        : { ok: true, messages: [message(5)], olderCursor: null },
    );
  }
  if (action === "post") {
    const filePath =
      typeof body.filePath === "string"
        ? body.filePath
        : typeof body.threadId === "string"
          ? (THREAD_FILES[body.threadId] ?? null)
          : null;
    const channelWireId =
      filePath !== null
        ? null
        : typeof body.channelWireId === "string"
          ? body.channelWireId
          : "wire-dm";
    return Response.json({
      ok: true,
      message: { ...posted(9), workspaceId: body.workspaceId, channelWireId, filePath },
    });
  }
  return Response.json({
    ok: true,
    messages: [
      {
        ...message(9, { threadId: "thread-dm" }),
        workspaceId: "trip",
        channelWireId: "wire-dm",
        filePath: null,
      },
      { ...message(4), workspaceId: "fundraiser", channelWireId: null, filePath: "docs/plan.md" },
    ],
    cursor: RELAY_CURSOR,
    more: false,
  });
}

function fixture(
  options: { answer?: (call: Call) => Response | Promise<Response>; deadlineMs?: number } = {},
) {
  const calls: Call[] = [];
  const client: PersonalAgentClient = {
    call: async (action, body) => {
      if (action === "workspaces") return Response.json(REACH);
      calls.push({ action, body });
      return (options.answer ?? relay)({ action, body });
    },
  };
  async function serve(request: Request): Promise<Response> {
    const result = await servePersonalMcp(request, {
      client,
      admitLargeBody: () => () => {},
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + (options.deadlineMs ?? 35_000),
    });
    return result
      ? new Response(result.body, { status: result.status, headers: result.headers })
      : new Response(null, { status: 401 });
  }
  async function connect() {
    const mcp = new Client({ name: "test-agent", version: "1" });
    clients.push(mcp);
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL(`${origin}/mcp/agent/w/trip`), {
        fetch: async (input, init) => serve(new Request(input, init)),
      }),
    );
    return mcp;
  }
  return { calls, connect };
}

const structured = (result: unknown) =>
  (result as { structuredContent?: Record<string, unknown> }).structuredContent;
const textOf = (result: unknown) =>
  (result as { content: Array<{ text: string }> }).content[0]!.text;

const listRequest = () =>
  new Request(`${origin}/mcp/agent/w/trip`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
const probed = (answer: () => Promise<Response>) =>
  servePersonalMcp(listRequest(), {
    client: {
      call: async (action) => (action === "workspaces" ? answer() : Response.json({ ok: true })),
    },
    admitLargeBody: () => () => {},
    signal: new AbortController().signal,
    deadlineAtMs: Date.now() + 35_000,
  });

it("lists the workspaces from the reach check that starts each request", async () => {
  const f = fixture();
  const client = await f.connect();
  expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual([
    "dohc_delete_message",
    "dohc_list_files",
    "dohc_list_groups",
    "dohc_list_workspaces",
    "dohc_post_channel",
    "dohc_post_discussion",
    "dohc_read_channel",
    "dohc_read_discussion",
    "dohc_read_file",
    "dohc_wait_for_messages",
    "dohc_write_collection_files",
  ]);
  const listed = await client.callTool({ name: "dohc_list_workspaces", arguments: {} });
  expect(listed.isError).toBeFalsy();
  expect(structured(listed)).toEqual({
    ok: true,
    agent: { name: "Trip helper", handle: "Triphelper" },
    workspaces: [
      { workspace: "trip", name: "Trip", level: "comment", role: "owner", dmChannel: "wire-dm" },
      {
        workspace: "fundraiser",
        name: "Fundraiser",
        level: "view",
        role: "member",
        dmChannel: null,
      },
    ],
  });
  // The request's own reach check answers the list.
  expect(f.calls).toEqual([]);
});

// The agent's name comes from the reach check that starts the request.
const OUT_OF_REACH = {
  ok: false,
  code: "out_of_reach",
  error: "Trip helper can't reach this workspace. Its owner can change that in Settings › Agents.",
};
const VIEW_ONLY = {
  ok: false,
  code: "view_only",
  error:
    "Trip helper can read this workspace but not post in it. Its owner can change that in Settings › Agents.",
};
const refusedBy = (code: string, status: number) => () =>
  Response.json({ ok: false, code, error: "relay words" }, { status });

const WORKSPACE_TOOLS = [
  ["dohc_list_files", {}],
  ["dohc_list_groups", {}],
  ["dohc_read_file", { blobSha256: TEXT_SHA }],
  ["dohc_read_channel", { channel: "wire-dm" }],
  ["dohc_post_channel", { channel: "wire-dm", body: "done", idempotencyKey: "post-1" }],
  ["dohc_read_discussion", { path: "docs/plan.md" }],
  ["dohc_read_discussion", { threadId: "thread-plan" }],
  ["dohc_post_discussion", { path: "docs/plan.md", body: "done", idempotencyKey: "post-1" }],
] as const;

it("says a workspace is out of reach from every tool that names one, in this server's words", async () => {
  const f = fixture({ answer: refusedBy("personal_agent_out_of_reach", 403) });
  const client = await f.connect();
  for (const [name, args] of WORKSPACE_TOOLS) {
    const result = await client.callTool({ name, arguments: { workspace: "garden", ...args } });
    expect(result.isError, name).toBe(true);
    expect(structured(result), name).toEqual(OUT_OF_REACH);
    expect(textOf(result), name).not.toContain("relay words");
  }
  expect(f.calls.map((call) => call.body.workspaceId)).toEqual(WORKSPACE_TOOLS.map(() => "garden"));
});

it("says a View agent can read but not post, in a channel, in a thread or on a file", async () => {
  const f = fixture({
    answer: (call) =>
      call.action === "post" ? refusedBy("personal_agent_view_only", 403)() : relay(call),
  });
  const client = await f.connect();
  for (const [name, place] of [
    ["dohc_post_channel", { channel: "wire-dm" }],
    ["dohc_post_channel", { threadId: "thread-dm" }],
    ["dohc_post_discussion", { path: "docs/plan.md" }],
    ["dohc_post_discussion", { threadId: "thread-plan" }],
  ] as const) {
    const result = await client.callTool({
      name,
      arguments: { workspace: "fundraiser", ...place, body: "done", idempotencyKey: "post-1" },
    });
    expect(result.isError, name).toBe(true);
    expect(structured(result), name).toEqual(VIEW_ONLY);
    expect(textOf(result), name).not.toContain("relay words");
  }
  expect(
    structured(
      await client.callTool({
        name: "dohc_read_channel",
        arguments: { workspace: "fundraiser", channel: "wire-dm" },
      }),
    ),
  ).toMatchObject({ ok: true, messages: [message(3)] });
  expect(
    structured(
      await client.callTool({
        name: "dohc_read_discussion",
        arguments: { workspace: "fundraiser", path: "docs/plan.md" },
      }),
    ),
  ).toMatchObject({ ok: true, messages: [message(5)] });
  expect(
    structured(
      await client.callTool({
        name: "dohc_read_discussion",
        arguments: { workspace: "fundraiser", threadId: "thread-gone" },
      }),
    ),
  ).toMatchObject({
    ok: true,
    path: "docs/gone.md",
    messages: [message(5, { threadId: "thread-gone" })],
  });
});

it("says a Room is shared when a post there is refused, in a new thread or a reply", async () => {
  const f = fixture({
    answer: (call) =>
      call.action === "post" ? refusedBy("personal_agent_room_shared", 403)() : relay(call),
  });
  const client = await f.connect();
  for (const place of [{ channel: "wire-room" }, { threadId: "thread-room" }]) {
    const result = await client.callTool({
      name: "dohc_post_channel",
      arguments: { workspace: "fundraiser", ...place, body: "done", idempotencyKey: "post-1" },
    });
    expect(result.isError).toBe(true);
    expect(structured(result)).toEqual({
      ok: false,
      code: "room_shared",
      error: "This Room is shared, so Trip helper doesn't take part in it until the share ends.",
    });
  }
});

const WRITE = {
  workspace: "trip",
  submitId: "write-1",
  files: [{ path: "trip/packing/Socks.md", basedOnBlobSha256: null, text: "Socks" }],
};

it("takes a write only in a request of its own, and a large one only with a body slot and a workspace at Edit", async () => {
  const atEdit = {
    ...REACH,
    workspaces: [{ ...REACH.workspaces[0]!, level: "edit" }, REACH.workspaces[1]!],
  };
  const calls: PersonalAgentAction[] = [];
  const serve = (
    body: unknown,
    reach: unknown,
    admitLargeBody: (agentId: string) => (() => void) | null,
  ) =>
    servePersonalMcp(
      new Request(`${origin}/mcp/agent/w/trip`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify(body),
      }),
      {
        client: {
          call: async (action) => {
            calls.push(action);
            return action === "workspaces"
              ? Response.json(reach)
              : Response.json({ ok: true, submitId: "write-1" });
          },
        },
        admitLargeBody,
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 35_000,
      },
    );
  const write = (text: string, id = 1) => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: {
      name: "dohc_write_collection_files",
      arguments: { ...WRITE, files: [{ ...WRITE.files[0]!, text }] },
    },
  });

  const batched = await serve(
    [write("Socks"), { jsonrpc: "2.0", id: 2, method: "tools/list" }],
    atEdit,
    () => () => {},
  );
  expect(await new Response(batched!.body).json()).toEqual({
    jsonrpc: "2.0",
    id: null,
    error: {
      code: -32600,
      message: "Send dohc_write_collection_files in a request of its own, not in a batch.",
    },
  });
  expect(calls).toEqual(["workspaces"]);

  // A body past an ordinary request's size waits for a free slot, which the agent holds whichever token it sends.
  const asked: string[] = [];
  let released = 0;
  expect(
    (
      await serve(write("x".repeat(64 * 1024)), atEdit, (agentId) => {
        asked.push(agentId);
        return null;
      })
    )?.status,
  ).toBe(429);
  expect(asked).toEqual([REACH.agent.agentId]);
  await expect(
    serve(write("x".repeat(64 * 1024)), REACH, (agentId) => {
      asked.push(agentId);
      return () => {};
    }),
  ).rejects.toThrow(RangeError);
  expect(asked).toEqual([REACH.agent.agentId]);
  await serve(write("x".repeat(64 * 1024)), atEdit, () => () => {
    released++;
  });
  expect(released).toBe(1);
});

it("answers null for a token the relay doesn't accept, and words a reach check that fails", async () => {
  expect(
    await probed(async () => Response.json({ ok: false, code: "not_found" }, { status: 404 })),
  ).toBeNull();

  const limited = await probed(async () =>
    Response.json({ ok: false, code: "link_read_rate_limited" }, { status: 429 }),
  );
  expect(limited?.status).toBe(429);
  expect(await new Response(limited!.body).json()).toEqual({
    ok: false,
    code: "rate_limited",
    error: "This agent has reached its request limit. Try again in a minute.",
  });

  for (const answer of [
    async () => Response.json({ ok: false, code: "personal_agent_unavailable" }, { status: 503 }),
    async () => Response.json({ ok: true, workspaces: "trip" }),
    async () => {
      throw new Error("connection reset");
    },
  ]) {
    const unavailable = await probed(answer);
    expect(unavailable?.status).toBe(503);
    expect(await new Response(unavailable!.body).json()).toEqual({
      ok: false,
      code: "unavailable",
      error: PERSONAL_SIGN_IN_UNAVAILABLE,
    });
  }
});
