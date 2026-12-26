import { LINK_REFUSALS, linkRefusalBody } from "@dohc/security-contract/link-refusal";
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

async function stack(options?: Parameters<typeof testStorage>[0]) {
  const storage = await testStorage(options);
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
    nowMs: () => Date.now(),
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
  const app = createShareWebApplication({
    relayUrl: "http://relay.test",
    publicRelayUrl: "https://relay.test",
    relayExchangeKey: RELAY_EXCHANGE_KEY,
    publicHosts: new Set([HOST]),
    publicEditRelease: { version: 1 },
    linkLive: { publicOrigin: ORIGIN, ...liveLimits },
    fetchRelay: relay,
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
  const commentLink = async () => {
    const created = await relay(
      request(
        OWNER,
        `/sync/${WORKSPACE}/shares/links`,
        jsonBody({ paths: ["team"], access: "comment" }),
      ),
    );
    expect(created.status, await created.clone().text()).toBe(200);
    return linkSecret(((await created.json()) as { url: string }).url);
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
    commentLink,
    linkPosts,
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
    readComments: () => s.send("/api/view/discussion", { headers }),
    comment: (body: string) =>
      s.send("/api/view/discussion", {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ body, idempotencyKey: "comment-1" }),
      }),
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

async function connectDirect(s: Stack, secret: string) {
  const sessionIds: string[] = [];
  const client = new Client({ name: "direct-group-agent", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp/s/${secret}`), {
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

it("gives two direct share-link MCP clients separate principals for Group posts and requires OAuth for wait", async () => {
  const s = await stack();
  const link = await s.link("read-write");
  const first = await connectDirect(s, link.secret);
  const second = await connectDirect(s, link.secret);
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

it("tells a new person that a link is full, in Group chat, a comment and an agent's comment", async () => {
  const s = await stack({ linkDiscussionPrincipalLimit: 1 });
  const group = (await s.link("read-write")).secret;
  const files = await s.commentLink();
  const post = { body: "Hi", idempotencyKey: "post-1" };
  const member = await browser(s, group);
  expect((await member.post(post)).status).toBe(200);
  expect((await (await browser(s, files)).comment("Hi")).status).toBe(200);

  const visitor = await browser(s, group);
  const commenter = await browser(s, files);
  for (const refused of [await visitor.post(post), await commenter.comment("Hi")])
    expect([refused.status, await refused.json()]).toEqual([403, linkRefusalBody("link_full")]);
  const { client } = await connectDirect(s, files);
  const agent = await client.callTool({
    name: "dohc_post_discussion",
    arguments: { body: "Hi", idempotencyKey: "agent-1" },
  });
  expect(agent.isError).toBe(true);
  expect(agent.content).toEqual([{ type: "text", text: LINK_REFUSALS.link_full.error }]);

  // A full link still reads, and the people already on it still post.
  expect((await visitor.read(history)).status).toBe(200);
  expect((await commenter.readComments()).status).toBe(200);
  expect((await member.post({ ...post, idempotencyKey: "post-2" })).status).toBe(200);
});
