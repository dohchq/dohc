import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, expect, it } from "vitest";
import {
  chatChannelCreate,
  chatMessageAppend,
  chatThreadCreate,
  closeTestStorages,
  jsonBody,
  linkSecret,
  RELAY_EXCHANGE_KEY,
  request,
  sequenced,
  testHandler,
  testStorage,
} from "../../sync-relay/src/testing";
import { signInAgent } from "./mcpSignIn.test-helper";
import { createShareWebApplication } from "./server";

const ORIGIN = "https://share.example.test";
const HOST = "share.example.test";
const OWNER = "owner";
const WORKSPACE = "workspace-link-chat";
const CHANNEL = "wire-team";
// Public Edit, which a read-write Group link needs, needs share-web's live limits too.
const liveLimits = {
  requests: {
    maxPendingRequests: 4,
    maxRequestBytes: 2048,
    maxResponseBytes: 8192,
    timeoutMs: 1000,
  },
  editor: {
    provider: {
      frames: {
        receive: {
          maxFrameBytes: 1024,
          maxStateVectorBytes: 4096,
          maxUpdateBytes: 8192,
          maxSyncBytes: 16384,
        },
        maxQueuedBytes: 16384,
        maxQueuedFrames: 64,
        maxControlBytes: 4096,
        maxControlFrames: 8,
        maxAssemblyBytes: 16384,
      },
      maxPendingUpdateBytes: 16384,
      maxPendingUpdates: 8,
      maxDeliveryAttempts: 4,
    },
    maxHttpResponseBytes: 16384,
    maxSocketBufferedBytes: 16384,
    connectTimeoutMs: 2000,
    sendTimeoutMs: 500,
    drainPollMs: 10,
  },
};

const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await closeTestStorages();
});

type LoggedOp = { originId: string; opKind: string; payload: Record<string, unknown> };

async function stack(
  options: Parameters<typeof testStorage>[0] & {
    nowMs?: () => number;
    directMcpRefreshDrainMs?: number;
    beforeRelay?: (incoming: Request) => Promise<void>;
  } = {},
) {
  const {
    nowMs = () => Date.now(),
    directMcpRefreshDrainMs,
    beforeRelay,
    ...storageOptions
  } = options;
  const storage = await testStorage(storageOptions);
  storage.workspaces.claim({ workspaceId: WORKSPACE, ownerUserId: OWNER, createdAtMs: 1 });
  storage.appendLogBatch({
    workspaceId: WORKSPACE,
    originId: "owner",
    ops: sequenced([
      chatChannelCreate(CHANNEL, { name: "Team", type: "both", folderPath: "team" }),
      chatThreadCreate("thread-team", CHANNEL),
      chatMessageAppend("owner-first", "thread-team", "Welcome", {
        authorUserId: OWNER,
        authorDisplayName: "Ada",
      }),
    ]).map(({ payload, ...op }) => ({ ...op, payloadJson: JSON.stringify(payload) })),
  });
  const relay = testHandler(storage, {
    nowMs,
    publicEditRelease: { version: 1 },
    relayExchangeKey: RELAY_EXCHANGE_KEY,
    namedBrowserSessionLimits: {
      maxSessions: 8,
      retentionMs: 60_000,
      maxPendingRequests: 4,
      maxRequestBytes: 8192,
      maxResponseBytes: 16384,
      timeoutMs: 1000,
    },
  });
  const shared = await relay(
    request(
      OWNER,
      `/sync/${WORKSPACE}/shares`,
      jsonBody({
        recipientUserId: "member",
        channelWireId: CHANNEL,
        paths: ["team"],
        access: "read-write",
        subjectName: "Team",
      }),
    ),
  );
  expect(shared.status, await shared.clone().text()).toBe(200);
  const shareId = String(((await shared.json()) as { shareId: string }).shareId);
  const relayPaths: string[] = [];
  const relayCalls: string[] = [];
  // "METHOD /path" of relay calls whose next answer is lost after the relay made it:
  // before its response arrives or with its body broken.
  const lost = new Map<string, "connection" | "body">();
  const app = createShareWebApplication({
    relayUrl: "http://relay.test",
    publicRelayUrl: "https://relay.test",
    relayExchangeKey: RELAY_EXCHANGE_KEY,
    publicHosts: new Set([HOST]),
    publicEditRelease: { version: 1 },
    linkLive: { publicOrigin: ORIGIN, ...liveLimits },
    nowMs,
    ...(directMcpRefreshDrainMs !== undefined ? { directMcpRefreshDrainMs } : {}),
    fetchRelay: async (incoming) => {
      if (beforeRelay) await beforeRelay(incoming);
      const path = new URL(incoming.url).pathname,
        call = `${incoming.method} ${path}`,
        loss = lost.get(call);
      relayPaths.push(path);
      relayCalls.push(call);
      lost.delete(call);
      const answered = await relay(incoming);
      if (!loss) return answered;
      await answered.body?.cancel();
      if (loss === "connection") throw new TypeError("connection reset");
      const broken = new ReadableStream({
        start: (controller) => controller.error(new TypeError("connection reset")),
      });
      return new Response(broken, { status: answered.status, headers: answered.headers });
    },
  });
  const send = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("host", HOST);
    return app.handle(new Request(ORIGIN + path, { ...init, headers }));
  };
  const link = async (access: "read-only" | "read-write") => {
    const created = await relay(
      request(OWNER, `/sync/${WORKSPACE}/shares/${shareId}/links`, jsonBody({ access })),
    );
    expect(created.status, await created.clone().text()).toBe(200);
    const value = (await created.json()) as { grantId: string; url: string };
    return { grantId: value.grantId, secret: linkSecret(value.url) };
  };
  const revoke = async (grantId: string) => {
    const revoked = await relay(
      request(
        OWNER,
        `/sync/shares/${shareId}/revoke`,
        jsonBody({ workspaceId: WORKSPACE, grantId, expectedDependentGrantIds: [] }),
      ),
    );
    expect(revoked.status, await revoked.clone().text()).toBe(200);
  };
  const linkPosts = async () => {
    const page = (await (await relay(request(OWNER, `/sync/${WORKSPACE}/log?since=0`))).json()) as {
      ops: LoggedOp[];
    };
    return page.ops.filter(
      (op) => op.opKind === "chat.message.append" && op.originId.startsWith("relay:share-link:"),
    );
  };
  return {
    send,
    link,
    revoke,
    linkPosts,
    relayPaths,
    relayCalls,
    handle: app.handle,
    lost,
    storage,
    shareId,
  };
}

type Stack = Awaited<ReturnType<typeof stack>>;

async function browser(s: Stack, secret: string) {
  const exchanged = await s.send("/api/exchange", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ secret }),
  });
  expect(exchanged.status).toBe(200);
  const { session } = (await exchanged.json()) as { session: string };
  const cookie = exchanged.headers
    .getSetCookie()
    .map((value) => value.split(";", 1)[0]!)
    .join("; ");
  const headers = {
    origin: ORIGIN,
    "sec-fetch-site": "same-origin",
    "x-dohc-link-session": session,
    cookie,
  };
  return {
    read: (path: string) => s.send(`/api/view/chat/${path}`, { headers }),
    post: (body: Record<string, unknown>, changed: Record<string, string | null> = {}) => {
      const sent = new Headers({ ...headers, "content-type": "application/json" });
      for (const [name, value] of Object.entries(changed)) {
        if (value === null) sent.delete(name);
        else sent.set(name, value);
      }
      return s.send("/api/view/chat/messages", {
        method: "POST",
        headers: sent,
        body: JSON.stringify({ channelWireId: CHANNEL, ...body }),
      });
    },
  };
}

async function agent(s: Stack, secret: string, clientName = "Planner"): Promise<Client> {
  const signedIn = await signInAgent(s.send, ORIGIN, secret, clientName);
  const client = new Client({ name: "link-agent", version: "1" });
  clients.push(client);
  await client.connect(
    new StreamableHTTPClientTransport(new URL(signedIn.resource), {
      requestInit: { headers: { authorization: `Bearer ${signedIn.accessToken}` } },
      fetch: (input, init) => {
        const incoming = new Request(input, init);
        incoming.headers.set("host", HOST);
        return s.handle(incoming);
      },
    }),
  );
  return client;
}

const history = `messages?channelWireId=${CHANNEL}`;

it("posts only from the viewer page with the link's session", async () => {
  const s = await stack();
  const b = await browser(s, (await s.link("read-write")).secret);
  for (const changed of [
    { origin: "https://other.test" },
    { origin: null },
    { "sec-fetch-site": "cross-site" },
    { "x-dohc-link-session": null },
    { "content-type": "text/plain" },
  ] as Array<Record<string, string | null>>) {
    expect(
      (await b.post({ body: "Hi", idempotencyKey: "post-1" }, changed)).status,
      JSON.stringify(changed),
    ).toBe(404);
  }
  for (const extra of [
    { authorKind: "human" },
    { linkGrantId: "grant-0" },
    { messageId: "link-message:taken" },
  ]) {
    expect(
      (await b.post({ body: "Hi", idempotencyKey: "post-1", ...extra })).status,
      JSON.stringify(extra),
    ).toBe(404);
  }
  expect(await s.linkPosts()).toEqual([]);
});

it("lets a read-only link read the channel and refuses its post", async () => {
  const s = await stack();
  const b = await browser(s, (await s.link("read-only")).secret);
  expect(await (await b.read("channels")).json()).toMatchObject({
    channels: [{ channelWireId: CHANNEL, access: "read-only" }],
  });
  expect((await b.read(history)).status).toBe(200);
  const refused = await b.post({ body: "Hi", idempotencyKey: "post-1" });
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({ code: "link_view_access" });
  expect(await s.linkPosts()).toEqual([]);
});

it("refuses a revoked link's reads and posts", async () => {
  const s = await stack();
  const link = await s.link("read-write");
  const b = await browser(s, link.secret);
  expect((await b.read("channels")).status).toBe(200);
  await s.revoke(link.grantId);
  expect((await b.read("channels")).status).toBe(404);
  expect((await b.read(history)).status).toBe(404);
  expect((await b.post({ body: "Hi", idempotencyKey: "post-1" })).status).toBe(404);
  expect(await s.linkPosts()).toEqual([]);
});

it("lets an agent with only a read-write link read the channel and post, with the link as the author", async () => {
  const s = await stack();
  const link = await s.link("read-write");
  const mcp = await agent(s, link.secret);
  const tools = (await mcp.listTools()).tools.map((tool) => tool.name);
  expect(tools).toEqual(expect.arrayContaining(["dohc_read_group", "dohc_post_group"]));
  // The conversation the viewer shows for this link: the channel, in place of the share discussion.
  expect(tools.filter((name) => name.includes("discussion"))).toEqual([]);
  // The share's own answer names its channel; listing tools asks the relay nothing more.
  expect(s.relayPaths).not.toContain("/sync/link/chat/channels");
  const read = (await mcp.callTool({ name: "dohc_read_group", arguments: {} }))
    .structuredContent as { messages: unknown[]; nextCursor: number };
  expect(read.messages).toEqual([
    expect.objectContaining({ messageId: "owner-first", body: "Welcome" }),
  ]);

  const posted = await mcp.callTool({
    name: "dohc_post_group",
    arguments: { body: "On it", idempotencyKey: "agent-1", threadId: "thread-team" },
  });
  expect(posted.isError).toBeFalsy();
  expect((posted.structuredContent as { message: Record<string, unknown> }).message).toMatchObject({
    threadId: "thread-team",
    authorKind: "link",
    authorDisplayName: "Planner",
    linkAgent: true,
    body: "On it",
  });
  const [stored] = await s.linkPosts();
  expect(stored?.payload).toMatchObject({
    threadId: "thread-team",
    authorKind: "link",
    linkGrantId: link.grantId,
    body: "On it",
    agentConnectionId: expect.any(String),
  });
  expect(stored?.payload).not.toHaveProperty("authorUserId");
  expect(s.relayCalls).toContain("POST /sync/link/agent-chat/post");
  expect(s.relayCalls).not.toContain("POST /sync/link/chat/messages");
  expect(s.relayCalls).toContain("GET /sync/link/chat/messages");

  const followed = (
    await mcp.callTool({ name: "dohc_read_group", arguments: { since: read.nextCursor } })
  ).structuredContent as { messages: unknown[] };
  expect(followed.messages).toEqual([
    expect.objectContaining({ authorKind: "link", body: "On it" }),
  ]);

  expect(
    s.storage.setShareLinkWritesPaused({
      shareId: s.shareId,
      workspaceId: WORKSPACE,
      actorUserId: OWNER,
      pausedAtMs: Date.now(),
    }),
  ).toBe(true);
  const paused = await mcp.callTool({
    name: "dohc_post_group",
    arguments: { body: "Again", idempotencyKey: "agent-2" },
  });
  expect(paused.isError).toBe(true);
  expect(paused.structuredContent).toEqual({
    ok: false,
    code: "link_discussion_paused",
    error: "The owner paused posts from share links. Try again later.",
  });
});

it("answers a post whose answer was lost as retryable, and its retry with the same key posts once", async () => {
  const s = await stack();
  const b = await browser(s, (await s.link("read-write")).secret);
  s.lost.set("POST /sync/link/chat/messages", "body");
  const lost = await b.post({ body: "Count me in", idempotencyKey: "post-1" });
  expect(lost.status).toBe(503);
  expect(await lost.json()).toMatchObject({ ok: false, code: "link_unavailable" });
  expect(await s.linkPosts()).toHaveLength(1);
  const retried = await b.post({ body: "Count me in", idempotencyKey: "post-1" });
  expect(retried.status).toBe(200);
  const { message } = (await retried.json()) as { message: { messageId: string } };
  expect((await s.linkPosts()).map((op) => op.payload.messageId)).toEqual([message.messageId]);

  const mcp = await agent(s, (await s.link("read-write")).secret);
  const post = { name: "dohc_post_group", arguments: { body: "On it", idempotencyKey: "agent-1" } };
  s.lost.set("POST /sync/link/agent-chat/post", "connection");
  const unknown = await mcp.callTool(post);
  expect(unknown.isError).toBe(true);
  expect(unknown.structuredContent).toEqual({
    ok: false,
    code: "link_unavailable",
    error:
      "dohc could not confirm this post, so it may have posted. Send it again with the same idempotencyKey and fields; it posts only once.",
  });
  expect(await s.linkPosts()).toHaveLength(2);
  expect((await mcp.callTool(post)).isError).toBeFalsy();
  expect(await s.linkPosts()).toHaveLength(2);
});

it("says what to do when the link's messages run out, or the owner blocks or pauses posts", async () => {
  const s = await stack({ discussionLifetimeMessageLimit: 1 });
  const refusal = async (response: Response) => ({
    status: response.status,
    body: await response.json(),
  });
  const link = await s.link("read-write");
  const first = await browser(s, link.secret),
    second = await browser(s, link.secret);
  expect((await first.post({ body: "One", idempotencyKey: "post-1" })).status).toBe(200);
  expect(await refusal(await first.post({ body: "Two", idempotencyKey: "post-2" }))).toEqual({
    status: 413,
    body: {
      ok: false,
      code: "discussion_limit_reached",
      error: "This link has reached its message limit. Ask the owner if you need to post more.",
    },
  });

  const other = await s.link("read-write");
  const blocked = await browser(s, other.secret);
  expect((await blocked.post({ body: "One", idempotencyKey: "post-1" })).status).toBe(200);
  const principalId = String(
    (await s.linkPosts()).find((op) => op.payload.linkGrantId === other.grantId)?.payload
      .linkPrincipalId,
  );
  expect(
    s.storage.setLinkPrincipalBlocked({
      shareId: s.shareId,
      workspaceId: WORKSPACE,
      principalId,
      actorUserId: OWNER,
      blockedAtMs: Date.now(),
    }),
  ).toBe(true);
  expect(await refusal(await blocked.post({ body: "Two", idempotencyKey: "post-2" }))).toEqual({
    status: 403,
    body: {
      ok: false,
      code: "link_discussion_blocked",
      error:
        "The owner stopped this link holder from posting. Ask the owner to allow your posts again.",
    },
  });

  expect(
    s.storage.setShareLinkWritesPaused({
      shareId: s.shareId,
      workspaceId: WORKSPACE,
      actorUserId: OWNER,
      pausedAtMs: Date.now(),
    }),
  ).toBe(true);
  expect(await refusal(await second.post({ body: "Hi", idempotencyKey: "post-1" }))).toEqual({
    status: 403,
    body: {
      ok: false,
      code: "link_discussion_paused",
      error: "The owner paused posts from share links. Try again later.",
    },
  });
});

it("gives two direct share-link MCP clients separate principals for Group posts and requires OAuth for wait", async () => {
  const s = await stack();
  const link = await s.link("read-write");
  const connectDirect = async () => {
    const sessionIds: string[] = [];
    const client = new Client({ name: "direct-group-agent", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp/s/${link.secret}`), {
        fetch: async (input, init) => {
          const forwarded = new Request(input, init);
          const res = await s.send(new URL(forwarded.url).pathname, {
            method: forwarded.method,
            headers: forwarded.headers,
            body: forwarded.body,
            // @ts-expect-error duplex required for streaming RequestInit in undici
            duplex: forwarded.body ? "half" : undefined,
          });
          const sid = res.headers.get("mcp-session-id");
          if (sid) sessionIds.push(sid);
          return res;
        },
      }),
    );
    clients.push(client);
    return { client, sessionIds };
  };

  const first = await connectDirect();
  const second = await connectDirect();
  expect(new Set(first.sessionIds).size).toBe(1);
  expect(new Set(second.sessionIds).size).toBe(1);
  expect(first.sessionIds[0]).not.toBe(second.sessionIds[0]);

  const posted1 = await first.client.callTool({
    name: "dohc_post_group",
    arguments: { body: "From first direct client", idempotencyKey: "shared-key" },
  });
  expect(posted1.structuredContent).toMatchObject({
    ok: true,
    message: { body: "From first direct client", authorKind: "link" },
  });

  // Same idempotencyKey from a second independent direct client does not collide because principals differ.
  const posted2 = await second.client.callTool({
    name: "dohc_post_group",
    arguments: { body: "From second direct client", idempotencyKey: "shared-key" },
  });
  expect(posted2.structuredContent).toMatchObject({
    ok: true,
    message: { body: "From second direct client", authorKind: "link" },
  });

  const posts = (await s.linkPosts()).filter((op) => op.payload.linkGrantId === link.grantId);
  expect(posts).toHaveLength(2);
  const principals = posts.map((op) => String(op.payload.linkPrincipalId));
  expect(principals[0]).not.toBe(principals[1]);

  // Blocking the first direct client leaves the second able to post.
  expect(
    s.storage.setLinkPrincipalBlocked({
      shareId: s.shareId,
      workspaceId: WORKSPACE,
      principalId: principals[0]!,
      actorUserId: OWNER,
      blockedAtMs: Date.now(),
    }),
  ).toBe(true);
  const blocked = await first.client.callTool({
    name: "dohc_post_group",
    arguments: { body: "Blocked", idempotencyKey: "after-block" },
  });
  expect(blocked.structuredContent).toMatchObject({
    ok: false,
    code: "link_discussion_blocked",
  });
  const allowed = await second.client.callTool({
    name: "dohc_post_group",
    arguments: { body: "Still allowed", idempotencyKey: "after-block" },
  });
  expect(allowed.structuredContent).toMatchObject({ ok: true });

  // Waiting for mentions requires OAuth so the relay can assign a persistent handle.
  const waited = await first.client.callTool({
    name: "dohc_wait_for_messages",
    arguments: { timeoutMs: 0 },
  });
  expect(waited.isError).toBe(true);
  expect(waited.structuredContent).toMatchObject({
    ok: false,
    code: "oauth_required",
  });
});

it("rejects retries on an expired direct Mcp-Session-Id with 404 instead of duplicating a post under a new principal", async () => {
  let clock = 1_000_000;
  const s = await stack({ nowMs: () => clock });
  const link = await s.link("read-write");
  const mcpCall = (body: Record<string, unknown>, sessionId?: string) =>
    s.send(`/mcp/s/${link.secret}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      body: JSON.stringify(body),
    });

  const first = await mcpCall({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "dohc_post_group",
      arguments: { body: "Post once", idempotencyKey: "once-key" },
    },
  });
  expect(first.status).toBe(200);
  const sid = first.headers.get("mcp-session-id")!;
  expect(sid).toBeTruthy();

  // Advance past the 30-minute idle timeout; retrying with the expired session ID must return 404, not post again.
  clock += 31 * 60 * 1_000;
  const retried = await mcpCall(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "dohc_post_group",
        arguments: { body: "Post once", idempotencyKey: "once-key" },
      },
    },
    sid,
  );
  expect(retried.status).toBe(404);
  expect(
    (await s.linkPosts()).filter((op) => op.payload.linkGrantId === link.grantId),
  ).toHaveLength(1);
});

it("drains in-flight direct MCP calls before rotating capability on refresh, and returns 503 when a session is busy", async () => {
  let clock = 2_000_000;
  let releaseHeldPost!: () => void;
  let postEntered!: () => void;
  const postHeld = new Promise<void>((resolve) => {
    releaseHeldPost = resolve;
  });
  const waitPostEntered = new Promise<void>((resolve) => {
    postEntered = resolve;
  });
  let holdChatPost = false;
  let holdReads = false;
  const readHolders: Array<() => void> = [];

  const s = await stack({
    nowMs: () => clock,
    beforeRelay: async (incoming) => {
      const path = new URL(incoming.url).pathname;
      if (holdChatPost && incoming.method === "POST" && path === "/sync/link/chat/messages") {
        holdChatPost = false;
        postEntered();
        await postHeld;
      }
      if (holdReads && path === "/sync/link/share") {
        await new Promise<void>((resolve) => readHolders.push(resolve));
      }
    },
  });
  const link = await s.link("read-write");
  const mcpCall = (body: Record<string, unknown>, sessionId?: string) =>
    s.send(`/mcp/s/${link.secret}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      body: JSON.stringify(body),
    });

  const init = await mcpCall({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  expect(init.status).toBe(200);
  const sid = init.headers.get("mcp-session-id")!;

  // Start a Group post before refresh window (45 min capability TTL, ~31.5 min refresh window),
  // hold it in flight, advance 15 min into the refresh window, and issue a concurrent tools/list:
  // refresh must wait for the post to finish so neither fails.
  holdChatPost = true;
  const pendingPost = mcpCall(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "dohc_post_group",
        arguments: { body: "Across refresh", idempotencyKey: "refresh-race-1" },
      },
    },
    sid,
  );
  await waitPostEntered;
  clock += 15 * 60 * 1_000;
  const pendingList = mcpCall({ jsonrpc: "2.0", id: 3, method: "tools/list" }, sid);
  // Yield microtasks so pendingList queues on waitForSessionIdle before releasing the held post.
  await Promise.resolve();
  await Promise.resolve();
  expect(s.relayPaths).not.toContain("/sync/link-refresh");
  releaseHeldPost();
  const [postRes, listRes] = await Promise.all([pendingPost, pendingList]);
  expect(postRes.status).toBe(200);
  expect(listRes.status).toBe(200);
  expect(s.relayPaths).toContain("/sync/link-refresh");
  expect(
    (await s.linkPosts()).filter((op) => op.payload.linkGrantId === link.grantId),
  ).toHaveLength(1);

  // 5 parallel calls on the same direct session: 5th hits mcpLimiter (cap 4) and returns retryable 503, not 404.
  holdReads = true;
  let allFourHeld!: () => void;
  const waitAllFourHeld = new Promise<void>((resolve) => {
    allFourHeld = resolve;
  });
  const parallel = [1, 2, 3, 4].map((n) =>
    mcpCall({ jsonrpc: "2.0", id: 10 + n, method: "tools/list" }, sid),
  );
  const poll = setInterval(() => {
    if (readHolders.length >= 4) {
      clearInterval(poll);
      allFourHeld();
    }
  }, 5);
  await waitAllFourHeld;
  const fifth = await mcpCall({ jsonrpc: "2.0", id: 15, method: "tools/list" }, sid);
  expect(fifth.status).toBe(503);
  holdReads = false;
  for (const release of readHolders.splice(0)) release();
  for (const res of await Promise.all(parallel)) expect(res.status).toBe(200);
  // The session ID stays valid after the 503 busy answer.
  expect((await mcpCall({ jsonrpc: "2.0", id: 16, method: "tools/list" }, sid)).status).toBe(200);
});

it("returns 503 without rotating capability when a direct refresh drain times out with an active write", async () => {
  let clock = 3_000_000;
  let releaseHeldPost!: () => void;
  let postEntered!: () => void;
  const postHeld = new Promise<void>((resolve) => {
    releaseHeldPost = resolve;
  });
  const waitPostEntered = new Promise<void>((resolve) => {
    postEntered = resolve;
  });
  let holdChatPost = false;

  const s = await stack({
    nowMs: () => clock,
    directMcpRefreshDrainMs: 20,
    beforeRelay: async (incoming) => {
      const path = new URL(incoming.url).pathname;
      if (holdChatPost && incoming.method === "POST" && path === "/sync/link/chat/messages") {
        holdChatPost = false;
        postEntered();
        await postHeld;
      }
    },
  });
  const link = await s.link("read-write");
  const mcpCall = (body: Record<string, unknown>, sessionId?: string) =>
    s.send(`/mcp/s/${link.secret}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      body: JSON.stringify(body),
    });

  const init = await mcpCall({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  expect(init.status).toBe(200);
  const sid = init.headers.get("mcp-session-id")!;

  holdChatPost = true;
  const pendingPost = mcpCall(
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "dohc_post_group",
        arguments: { body: "Slow write past drain", idempotencyKey: "drain-timeout-1" },
      },
    },
    sid,
  );
  await waitPostEntered;

  // Advance 15 min into refresh window (45 min TTL, ~31.5 min window) while the write is held past drain.
  clock += 15 * 60 * 1_000;
  const blockedRefresh = await mcpCall({ jsonrpc: "2.0", id: 4, method: "tools/list" }, sid);
  expect(blockedRefresh.status).toBe(503);
  expect(s.relayPaths).not.toContain("/sync/link-refresh");

  // Releasing the slow write must succeed with the unrotated capability and commit the post.
  releaseHeldPost();
  const postRes = await pendingPost;
  expect(postRes.status).toBe(200);
  expect(
    (await s.linkPosts()).filter((op) => op.payload.linkGrantId === link.grantId),
  ).toHaveLength(1);

  // Now that the session is idle, the next call refreshes cleanly and succeeds.
  const afterIdle = await mcpCall({ jsonrpc: "2.0", id: 5, method: "tools/list" }, sid);
  expect(afterIdle.status).toBe(200);
  expect(s.relayPaths).toContain("/sync/link-refresh");
});
