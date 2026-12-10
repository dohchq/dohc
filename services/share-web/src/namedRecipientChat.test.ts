import { getCookies } from "better-auth/cookies";
import { afterEach, expect, it, vi } from "vitest";
import { UnauthorizedError, type ResolveActor } from "@dohc/workspace-auth/session";
import { createSyncRelayHandler } from "../../sync-relay/src/server";
import { DiscussionActivityHub } from "../../sync-relay/src/discussionActivity";
import {
  chatChannelCreate,
  chatMessageAppend,
  chatThreadCreate,
  testStorage,
  closeTestStorages,
  sequenced,
} from "../../sync-relay/src/testing";
import { createShareWebApplication } from "./server";
import { createNamedRecipientChatClient } from "./namedRecipientChat";

const origin = "https://share.example.test",
  exchangeKey = "named-chat-exchange-key-at-least-32-characters";
const cookieName = getCookies({ baseURL: origin }).sessionToken.name;
const limits = {
  maxPendingRequests: 2,
  maxRequestBytes: 4096,
  maxResponseBytes: 16384,
  timeoutMs: 1000,
};
const history = "messages?shareId=share&channelWireId=wire";
function request(path = history, user = "alice", input?: unknown): Request {
  return new Request(`${origin}/api/named-chat/${path}`, {
    method: input === undefined ? "GET" : "POST",
    ...(input === undefined ? {} : { body: JSON.stringify(input) }),
    headers: {
      host: "share.example.test",
      origin,
      cookie: `${cookieName}=${user}`,
      "content-type": "application/json",
    },
  });
}
const message = {
  shareId: "share",
  channelWireId: "wire",
  id: "retry-id",
  body: "Browser message",
  authorKind: "human",
};

async function fixture(access: "read-only" | "read-write" = "read-write") {
  const storage = await testStorage(),
    activity = new DiscussionActivityHub();
  storage.workspaces.claim({ workspaceId: "workspace", ownerUserId: "owner", createdAtMs: 1 });
  storage.appendLogBatch({
    workspaceId: "workspace",
    originId: "owner",
    ops: sequenced([
      chatChannelCreate("wire", { name: "Team", type: "both", folderPath: "team" }),
      chatThreadCreate("thread", "wire"),
      chatMessageAppend("welcome", "thread", "Welcome", { authorUserId: "owner" }),
    ]).map(({ payload, ...op }) => ({ ...op, payloadJson: JSON.stringify(payload) })),
  });
  storage.createShare({
    share: {
      shareId: "share",
      workspaceId: "workspace",
      granterUserId: "owner",
      createdAtMs: 1,
      selectorJson: JSON.stringify({
        kind: "group",
        channelWireId: "wire",
        paths: ["team"],
        versionId: null,
      }),
      labels: { subjectName: "Team" },
    },
    grant: {
      shareId: "share",
      grantId: "grant",
      principalKind: "user",
      principalUserId: "alice",
      principalEmail: null,
      access,
      generation: 1,
      status: "active",
      createdAtMs: 1,
      revokedAtMs: null,
      parentGrantId: null,
    },
  });
  const resolveActor = vi.fn<ResolveActor>((incoming, workspaceId) => {
    expect([...incoming.headers.keys()]).toEqual(["cookie"]);
    const cookie = incoming.headers.get("cookie"),
      userId = cookie?.slice(cookieName.length + 1);
    if (!cookie?.startsWith(`${cookieName}=`) || !userId) throw new UnauthorizedError();
    return { userId, workspaceId };
  });
  const relay = createSyncRelayHandler({
    storage,
    resolveActor,
    lookupUserDisplayName: (userId) => (userId === "alice" ? "Alice" : userId),
    discussionActivity: activity,
    shareWebOrigin: origin,
    relayExchangeKey: exchangeKey,
    namedBrowserSessionLimits: { ...limits, maxSessions: 8, retentionMs: 60_000 },
  });
  const forwarded: Request[] = [];
  const web = createShareWebApplication({
    relayUrl: "http://relay.invalid",
    publicRelayUrl: "https://relay.test",
    publicHosts: new Set(["share.example.test"]),
    accountAuth: { upstreamUrl: "http://auth.invalid", publicOrigin: origin },
    relayExchangeKey: exchangeKey,
    namedBrowserSessionLimits: limits,
    fetchRelay: (incoming) => {
      forwarded.push(incoming.clone());
      return relay(incoming);
    },
  });
  return { storage, relay, resolveActor, forwarded, web, activity };
}
afterEach(async () => {
  vi.useRealTimers();
  await closeTestStorages();
});

it("exposes channel metadata and plain message reads/posts through the named account session", async () => {
  const f = await fixture(),
    incoming = request("messages", "alice", message);
  incoming.headers.set("cookie", `${cookieName}=alice; dohc_link=secret; unrelated=secret`);
  incoming.headers.set("authorization", "Bearer forged");
  incoming.headers.set("x-user-id", "owner");
  incoming.headers.set("x-dohc-relay-exchange-key", "forged");
  const channels = await f.web.handle(request("channels?grantId=grant"));
  expect(channels.status).toBe(200);
  expect(await channels.json()).toMatchObject({
    shareId: "share",
    userId: "alice",
    maxPostBytes: limits.maxRequestBytes,
    maxBodyBytes: 65536,
    channels: [{ channelWireId: "wire", name: "Team", access: "read-write" }],
  });
  const posted = await f.web.handle(incoming),
    result = await posted.json();
  expect(posted.status).toBe(200);
  expect(result).toMatchObject({
    message: {
      body: message.body,
      authorDisplayName: "Alice",
      authorUserId: "alice",
      authorKind: "human",
    },
  });
  expect(await (await f.web.handle(request("messages", "alice", message))).json()).toEqual(result);
  const read = await f.web.handle(request());
  expect(await read.json()).toMatchObject({
    messages: [
      expect.objectContaining({ body: message.body }),
      expect.objectContaining({ body: "Welcome" }),
    ],
  });
  expect(read.headers.get("cache-control")).toBe("private, no-store");
  expect(read.headers.get("set-cookie")).toBeNull();
  for (const forwarded of f.forwarded) {
    expect(forwarded.headers.get("cookie")).toBe(`${cookieName}=alice`);
    expect(forwarded.headers.get("x-dohc-relay-exchange-key")).toBe(exchangeKey);
    expect(forwarded.headers.has("authorization")).toBe(false);
    expect(forwarded.headers.has("x-user-id")).toBe(false);
  }
});

it("preserves server refusals for read-only recipients, forged authors, removed access, and strangers", async () => {
  const f = await fixture("read-only");
  expect((await f.web.handle(request())).status).toBe(200);
  const denied = await f.web.handle(request("messages", "alice", message));
  expect(denied.status).toBe(403);
  expect(await denied.json()).toMatchObject({ code: "share_read_only" });
  expect((await f.web.handle(request(history, "bob"))).status).toBe(404);
  expect((await f.web.handle(request("messages", "bob", message))).status).toBe(404);
  f.storage.revokeShareGrant({ shareId: "share", grantId: "grant", revokedAtMs: 5 });
  expect((await f.web.handle(request())).status).toBe(404);
  expect((await f.web.handle(request("messages", "alice", message))).status).toBe(404);
  const writable = await fixture();
  expect(
    (await writable.web.handle(request("messages", "alice", { ...message, authorUserId: "owner" })))
      .status,
  ).toBe(403);
  expect(
    (await writable.web.handle(request("messages", "alice", { ...message, ops: [] }))).status,
  ).toBe(403);
});

it("enforces same-origin writes, account cookie selection, and request bounds before contacting the relay", async () => {
  const f = await fixture();
  for (const change of [
    (r: Request) => r.headers.delete("origin"),
    (r: Request) => r.headers.set("origin", "https://other.test"),
    (r: Request) => r.headers.set("host", "other.test"),
    (r: Request) => r.headers.set("sec-fetch-site", "cross-site"),
    (r: Request) => r.headers.set("content-type", "text/plain"),
  ]) {
    const incoming = request("messages", "alice", message);
    change(incoming);
    expect((await f.web.handle(incoming)).status).toBe(404);
  }
  const oversized = await f.web.handle(
    request("messages", "alice", { ...message, body: "x".repeat(limits.maxRequestBytes) }),
  );
  expect(oversized.status).toBe(413);
  expect(await oversized.json()).toMatchObject({ code: "payload_too_large" });
  expect(f.forwarded).toHaveLength(0);
  const foreignRead = request();
  foreignRead.headers.set("origin", "https://other.test");
  expect((await f.web.handle(foreignRead)).status).toBe(404);
  expect(f.forwarded).toHaveLength(0);
  const agentRead = request();
  agentRead.headers.delete("origin");
  expect((await f.web.handle(agentRead)).status).toBe(200);
});

it("forwards the owner's chat under their workspace, and only from their own page", async () => {
  const f = await fixture(),
    owned = { ...message, shareId: "owner:workspace" };
  const channels = await f.web.handle(request("channels?workspaceId=workspace", "owner"));
  expect(channels.status).toBe(200);
  expect(await channels.json()).toMatchObject({
    shareId: "owner:workspace",
    userId: "owner",
    moderates: true,
    channels: [{ channelWireId: "wire", name: "Team", access: "read-write" }],
  });
  const posted = await f.web.handle(request("messages", "owner", owned));
  expect(posted.status).toBe(200);
  expect(await posted.json()).toMatchObject({
    shareId: "owner:workspace",
    message: { body: message.body, authorUserId: "owner", authorKind: "human" },
  });
  const read = await f.web.handle(
    request("messages?shareId=owner:workspace&channelWireId=wire", "owner"),
  );
  expect(await read.json()).toMatchObject({
    messages: [
      expect.objectContaining({ body: message.body }),
      expect.objectContaining({ body: "Welcome" }),
    ],
  });
  expect(f.forwarded.map((r) => r.headers.get("authorization"))).toEqual(
    Array(3).fill("DohcOwner workspace"),
  );
  // A member using the owner's form gets what a stranger gets.
  expect((await f.web.handle(request("channels?workspaceId=workspace"))).status).toBe(404);
  expect((await f.web.handle(request("messages", "alice", owned))).status).toBe(404);
  const sent = f.forwarded.length;
  for (const change of [
    (r: Request) => r.headers.set("sec-fetch-site", "cross-site"),
    (r: Request) => r.headers.set("origin", "https://other.test"),
    (r: Request) => r.headers.delete("origin"),
    (r: Request) => r.headers.set("content-type", "text/plain"),
  ]) {
    const incoming = request("messages", "owner", owned);
    change(incoming);
    expect((await f.web.handle(incoming)).status).toBe(404);
  }
  const crossSiteRead = request("channels?workspaceId=workspace", "owner");
  crossSiteRead.headers.set("sec-fetch-site", "cross-site");
  expect((await f.web.handle(crossSiteRead)).status).toBe(404);
  expect((await f.web.handle(request("channels?workspaceId=work%20space", "owner"))).status).toBe(
    404,
  );
  expect(
    (await f.web.handle(request("messages", "owner", { ...owned, shareId: "owner:a/b" }))).status,
  ).toBe(404);
  expect(f.forwarded).toHaveLength(sent);
});

it("passes a link holder's post through as a link post with no account, and refuses one that names an account", async () => {
  const f = await fixture();
  const payload = {
    messageId: "link-message:1",
    threadId: "thread",
    body: "From a link",
    authorKind: "link",
    authorDisplayName: "Sam",
    linkGrantId: "grant-link",
    linkPrincipalId: "principal",
    createdAtMs: 5,
  };
  f.storage.appendLogBatch({
    workspaceId: "workspace",
    originId: "relay:share-link:principal",
    ops: [
      {
        originSeq: 0,
        opKind: "chat.message.append",
        payloadJson: JSON.stringify(payload),
        recordedAtMs: 5,
      },
    ],
  });
  const read = await f.web.handle(request());
  expect(read.status).toBe(200);
  expect((await read.json()).messages[0]).toEqual({
    relaySeq: expect.any(Number),
    messageId: "link-message:1",
    threadId: "thread",
    authorUserId: null,
    authorDisplayName: "Sam",
    authorKind: "link",
    linkAgent: false,
    authorOwnerDisplayName: null,
    createdAtMs: 5,
    body: "From a link",
    bodyTooLarge: false,
    lane: "posts",
    parentMessageId: null,
    startsPost: false,
  });

  const forged = {
    relaySeq: 9,
    messageId: "m",
    threadId: "t",
    authorUserId: "alice",
    authorDisplayName: "Sam",
    authorKind: "link",
    linkAgent: false,
    authorOwnerDisplayName: null,
    createdAtMs: 5,
    body: "x",
    bodyTooLarge: false,
    lane: "posts",
    parentMessageId: null,
    startsPost: false,
  };
  const answering = (message: unknown) =>
    createNamedRecipientChatClient({
      relayUrl: "http://relay.test",
      publicOrigin: origin,
      exchangeKey,
      limits,
      fetchRelay: async () =>
        Response.json({
          shareId: "share",
          channelWireId: "wire",
          messages: [message],
          deleted: [],
          nextCursor: 9,
          olderCursor: null,
        }),
    });
  expect((await answering(forged)(request())).status).toBe(404);
  // Only a post starts one.
  const human = { ...forged, authorKind: "human", authorUserId: "alice" };
  expect((await answering(human)(request())).status).toBe(200);
  expect((await answering({ ...human, lane: "chat", startsPost: true })(request())).status).toBe(
    404,
  );
});

it.each(["missing", "link-only", "duplicate"])(
  "answers a %s account cookie with signed_out before looking up the share",
  async (mode) => {
    const f = await fixture();
    for (const path of [history, "channels?grantId=missing"]) {
      const incoming = request(path);
      if (mode === "missing") incoming.headers.delete("cookie");
      else
        incoming.headers.set(
          "cookie",
          mode === "link-only" ? "dohc_link=secret" : cookieName + "=alice; " + cookieName + "=bob",
        );
      const response = await f.web.handle(incoming);
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ code: "signed_out" });
    }
    expect(f.forwarded).toHaveLength(0);
  },
);

it("forwards the owner's wake read, and refuses a member's before the relay", async () => {
  const f = await fixture();
  f.storage.replaceChatRunners({
    accountId: "owner",
    workspaceId: "workspace",
    installId: "laptop",
    computerLabel: "Laptop",
    runners: [{ agentId: "claude", handle: "claude", displayName: "Claude", enabled: true }],
    nowMs: Date.now(),
  });
  const posted = await f.web.handle(
    request("messages", "owner", {
      ...message,
      shareId: "owner:workspace",
      body: "@claude book a table",
    }),
  );
  expect(posted.status).toBe(200);
  const { messageId, threadId } = (
    (await posted.json()) as {
      message: { messageId: string; threadId: string };
    }
  ).message;
  const ask = { shareId: "owner:workspace", channelWireId: "wire", messageId, threadId };
  const read = await f.web.handle(request("wakes", "owner", ask));
  expect(read.status).toBe(200);
  expect(await read.json()).toEqual({
    shareId: "owner:workspace",
    channelWireId: "wire",
    messageId,
    wakes: [{ wakeId: expect.any(String), state: "waiting", agentName: "Claude" }],
  });
  expect((await f.web.handle(request("wakes", "alice", ask))).status).toBe(404);
  const sent = f.forwarded.length;
  for (const refused of [
    request("wakes", "alice", { ...ask, shareId: "share" }),
    request(`wakes?shareId=owner:workspace&channelWireId=wire`, "owner"),
  ]) {
    const response = await f.web.handle(refused);
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain("wake");
  }
  expect(f.forwarded).toHaveLength(sent);
});
