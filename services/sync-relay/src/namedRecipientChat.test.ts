import { afterEach, describe, expect, it, vi } from "vitest";
import { DiscussionActivityHub } from "./discussionActivity";
import { createShareReadQueries } from "./shareReadQueries";
import { appendNamedChatMessage, readSharedChannelPage } from "./namedRecipientChat";
import {
  RELAY_EXCHANGE_KEY,
  SHARE_WEB_ORIGIN,
  chatChannelCreate,
  chatMessageAppend,
  chatThreadCreate,
  closeTestStorages,
  json,
  jsonBody,
  request,
  resolveTestActor,
  sequenced,
  testHandler,
  testStorage,
} from "./testing";
import { UnauthorizedError } from "@dohc/workspace-auth/session";
import { inspectDatabase, storagePath } from "./testing";
import type { SyncRelayStorage, SyncRelayShareGrantRow } from "./storage";
import { holdLogReaders } from "./testing/logWakes";

const limits = {
  maxSessions: 8,
  retentionMs: 60_000,
  maxPendingRequests: 8,
  maxRequestBytes: 100_000,
  maxResponseBytes: 200_000,
  timeoutMs: 1000,
};
const workspaceId = "workspace",
  channelWireId = "wire-team",
  shareId = "share-chat";

async function fixture(
  activity = new DiscussionActivityHub(),
  maxResponseBytes = limits.maxResponseBytes,
  maxPendingRequests = limits.maxPendingRequests,
) {
  const storage = await testStorage();
  storage.workspaces.claim({ workspaceId, ownerUserId: "owner", createdAtMs: 1 });
  storage.appendLogBatch({
    workspaceId,
    originId: "owner",
    ops: sequenced([
      chatChannelCreate(channelWireId, { name: "Team", type: "both", folderPath: "team" }),
      chatThreadCreate("thread-team", channelWireId),
      chatMessageAppend("owner-first", "thread-team", "welcome", { authorUserId: "owner" }),
      chatChannelCreate("wire-private", { name: "Private" }),
      chatThreadCreate("thread-private", "wire-private"),
      chatMessageAppend("private", "thread-private", "SENTINEL", { authorUserId: "owner" }),
      chatMessageAppend("owner-second", "thread-team", "second", { authorUserId: "owner" }),
    ]).map(({ payload, ...op }) => ({ ...op, payloadJson: JSON.stringify(payload) })),
  });
  storage.createShare({
    share: {
      shareId,
      workspaceId,
      granterUserId: "owner",
      createdAtMs: 1,
      selectorJson: JSON.stringify({ kind: "chat", channelWireId }),
      labels: { subjectName: "Team" },
    },
    grant: grant("write", "alice", "read-write"),
  });
  addGrant(storage, grant("read", "reader", "read-only"));
  let clock = 2000;
  const lookupUserEmail = vi.fn((userId: string) => `${userId}@dohc.test`);
  const lookupUserDisplayName = vi.fn((userId: string): Promise<string | null> | string | null =>
    userId === "alice" ? "Alice" : userId,
  );
  const responseLimits = { ...limits, maxResponseBytes, maxPendingRequests };
  const handler = testHandler(storage, {
    lookupUserDisplayName,
    lookupVerifiedUserEmail: lookupUserEmail,
    nowMs: () => ++clock,
    discussionActivity: activity,
    namedBrowserSessionLimits: responseLimits,
    relayExchangeKey: RELAY_EXCHANGE_KEY,
    resolveActor: (incoming, workspaceId) => {
      if (incoming.headers.has("cookie")) {
        expect([...incoming.headers.keys()]).toEqual(["cookie"]);
        const match = /^session=(\w+)$/u.exec(incoming.headers.get("cookie") ?? "");
        if (!match) throw new UnauthorizedError();
        return { userId: match[1]!, workspaceId };
      }
      return resolveTestActor(incoming, workspaceId);
    },
  });
  const call = (path: string, user = "alice", init: RequestInit = {}) =>
    handler(
      new Request(`http://relay.test/sync/named-chat/${path}`, {
        ...init,
        headers: {
          ...Object.fromEntries(new Headers(init.headers)),
          cookie: `session=${user}`,
          origin: SHARE_WEB_ORIGIN,
          "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
        },
      }),
    );
  const post = (changes: Record<string, unknown> = {}, user = "alice") =>
    call(
      "messages",
      user,
      jsonBody({
        shareId,
        channelWireId,
        id: "request-1",
        body: "hello from browser",
        authorKind: "human",
        ...changes,
      }),
    );
  return {
    storage,
    handler,
    call,
    post,
    activity,
    lookupUserEmail,
    lookupUserDisplayName,
    responseLimits,
  };
}
function addGrant(storage: SyncRelayStorage, value: SyncRelayShareGrantRow) {
  const db = inspectDatabase(storagePath(storage));
  db.prepare(`INSERT INTO sync_relay_share_grants
    (grant_id, share_id, principal_kind, principal_user_id, principal_email, access, generation, status, created_at_ms, revoked_at_ms, parent_grant_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    value.grantId,
    value.shareId,
    value.principalKind,
    value.principalUserId,
    value.principalEmail,
    value.access,
    value.generation,
    value.status,
    value.createdAtMs,
    value.revokedAtMs,
    value.parentGrantId,
  );
  db.close();
}
function grant(grantId: string, userId: string, access: "read-only" | "read-write") {
  return {
    grantId,
    shareId,
    principalKind: "user" as const,
    principalUserId: userId,
    principalEmail: null,
    access,
    generation: 1,
    status: "active" as const,
    createdAtMs: 1,
    revokedAtMs: null,
    parentGrantId: null,
  };
}
const history = `messages?shareId=${shareId}&channelWireId=${channelWireId}`;
afterEach(() => {
  vi.useRealTimers();
  closeTestStorages();
});

describe("named browser chat authorization and replication", () => {
  it("serves a stored message's file links to its recipient as plain words, and to the owner as written", async () => {
    const f = await fixture();
    const body = "Read @[finance/budget.md#Q3] first";
    f.storage.appendLogBatch({
      workspaceId,
      originId: "owner",
      ops: [
        {
          originSeq: f.storage.maxOriginSeq(workspaceId, "owner") + 1,
          opKind: "chat.message.append",
          recordedAtMs: 9,
          payloadJson: JSON.stringify({
            messageId: "owner-link",
            threadId: "thread-team",
            body,
            authorKind: "human",
            authorDisplayName: "Owner",
            authorUserId: "owner",
            createdAtMs: 9,
          }),
        },
      ],
    });
    const page = await json(await f.call(history));
    expect(page.messages).toContainEqual(
      expect.objectContaining({
        messageId: "owner-link",
        body: "Read (a file not shared here) first",
      }),
    );
    expect(JSON.stringify(page)).not.toContain("finance");
    const shared = await json(
      await f.handler(
        request(
          "alice",
          `/sync/shares/${shareId}/log?since=0&limit=100&channelWireId=${channelWireId}`,
        ),
      ),
    );
    expect(JSON.stringify(shared)).not.toContain("finance");
    const own = await json(
      await f.handler(request("owner", `/sync/${workspaceId}/log?since=0&limit=100`)),
    );
    expect(own.ops).toContainEqual(
      expect.objectContaining({
        payload: expect.objectContaining({ messageId: "owner-link", body }),
      }),
    );
  });

  it("wakes every held log reader when a browser post lands, and none on its replay", async () => {
    const f = await fixture();
    const posted = holdLogReaders(f.activity, workspaceId);
    const response = await f.post();
    expect(response.status, await response.clone().text()).toBe(200);
    await posted.expectAllAnswered();

    const reposted = holdLogReaders(f.activity, workspaceId);
    expect((await f.post()).status).toBe(200);
    await reposted.expectNoneAnswered();
  });

  it("lets read-only recipients read and refuses writes at both relay entry points", async () => {
    const f = await fixture();
    expect((await f.call(history, "reader")).status).toBe(200);
    expect(await json(await f.call("channels?grantId=read", "reader"))).toMatchObject({
      channels: [{ access: "read-only" }],
    });
    expect((await f.post({}, "reader")).status).toBe(403);
    expect(
      (
        await f.handler(
          request(
            "reader",
            `/sync/shares/${shareId}/log`,
            jsonBody({ originId: "reader", ops: [] }),
          ),
        )
      ).status,
    ).toBe(403);
    for (const path of [history, "channels?grantId=write"])
      expect((await f.call(path, "stranger")).status).toBe(404);
    expect((await f.post({}, "stranger")).status).toBe(404);
  });

  it("refuses forged authors, foreign threads and channels, and every broader browser operation", async () => {
    const f = await fixture();
    for (const [input, status, code] of [
      [{ authorUserId: "owner" }, 403, "authorship_mismatch"],
      [{ threadId: "thread-private" }, 404, "not_found"],
      [{ channelWireId: "wire-private" }, 404, "not_found"],
      [{ ops: [] }, 403, "share_op_rejected"],
      [{ reaction: "yes" }, 403, "share_op_rejected"],
      [{ attachment: "object" }, 403, "share_op_rejected"],
      [{ authorKind: "link" }, 400, "bad_request"],
      [{ linkGrantId: "grant-0" }, 403, "share_op_rejected"],
      [{ linkPrincipalId: "principal" }, 403, "share_op_rejected"],
      [{ authorKind: "human", authorDisplayName: "Owner" }, 403, "share_op_rejected"],
      [{ authorKind: "human", authorOwnerDisplayName: "Owner" }, 403, "share_op_rejected"],
      [
        { authorKind: "agent", authorDisplayName: "Agent", authorOwnerDisplayName: "Owner" },
        403,
        "share_op_rejected",
      ],
      [{ authorKind: "automation", authorDisplayName: "Automation" }, 400, "bad_request"],
    ] as const) {
      const response = await f.post(input);
      expect(response.status).toBe(status);
      expect(await json(response)).toMatchObject({ code });
      expect(
        f.storage.fetchLogPage({ workspaceId, sinceRelaySeq: 7, limit: 100 }).rows,
      ).toHaveLength(0);
    }
    expect((await f.call(history.replace(channelWireId, "wire-private"))).status).toBe(404);
    expect(
      (await f.post({ threadId: "thread-team", authorKind: "agent", authorDisplayName: "Agent" }))
        .status,
    ).toBe(200);
    const before = await json(await f.call(history));
    expect(JSON.stringify(before)).not.toContain("SENTINEL");
  });

  it("revocation stops reads and posts, including a post racing the transaction guard", async () => {
    const f = await fixture();
    const append = f.storage.appendBrowserChatBatch.bind(f.storage);
    vi.spyOn(f.storage, "appendBrowserChatBatch").mockImplementation((input) => {
      f.storage.revokeShareGrant({ shareId, grantId: "write", revokedAtMs: 5 });
      return append(input);
    });
    expect((await f.post()).status).toBe(404);
    expect((await f.call(history)).status).toBe(404);
    expect((await f.post()).status).toBe(404);
    expect(f.storage.fetchLogPage({ workspaceId, sinceRelaySeq: 7, limit: 100 }).rows).toHaveLength(
      0,
    );
  });
});

it("claims a pending channel invitation only for the verified invited account", async () => {
  const f = await fixture();
  f.storage.createShare({
    share: {
      shareId: "share-pending",
      workspaceId,
      granterUserId: "owner",
      createdAtMs: 1,
      selectorJson: JSON.stringify({ kind: "chat", channelWireId }),
    },
    grant: {
      ...grant("pending", "invited", "read-only"),
      shareId: "share-pending",
      principalKind: "email",
      principalUserId: null,
      principalEmail: "invited@dohc.test",
    },
  });
  expect((await f.call("channels?grantId=pending", "stranger")).status).toBe(404);
  const response = await f.call("channels?grantId=pending", "invited");
  expect(response.status).toBe(200);
  expect(await json(response)).toMatchObject({
    shareId: "share-pending",
    userId: "invited",
    channels: [{ access: "read-only" }],
  });
  expect(f.storage.getShareGrant("pending")).toMatchObject({
    principalKind: "user",
    principalUserId: "invited",
  });
});

it("authenticates before existence lookups and refuses a trusted key with missing or foreign Origin", async () => {
  const f = await fixture();
  for (const path of [
    "channels?grantId=write",
    "channels?grantId=missing",
    history,
    history.replace(shareId, "missing"),
  ]) {
    const response = await f.call(path, "");
    expect(response.status).toBe(401);
    expect(await json(response)).toMatchObject({ code: "unauthorized" });
  }
  for (const origin of [null, "https://attacker.test"]) {
    const headers = new Headers({
      cookie: "session=alice",
      "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
    });
    if (origin !== null) headers.set("origin", origin);
    expect(
      (
        await f.handler(
          new Request("http://relay.test/sync/named-chat/channels?grantId=write", { headers }),
        )
      ).status,
    ).toBe(404);
  }
});

it("enforces human-only authorship and redacts out-of-reach file links in appendNamedChatMessage", async () => {
  const f = await fixture();
  const selector = {
    kind: "workspace" as const,
    role: "member" as const,
    reach: f.storage.memberReach(workspaceId, "alice", "member", "edit"),
  };
  const authorizeAppend = () => ({
    share: { shareId, workspaceId },
    effectiveSelector: selector,
  });
  await expect(
    appendNamedChatMessage({
      storage: f.storage,
      workspaceId,
      shareId,
      userId: "alice",
      humanOnly: true,
      channelWireId,
      id: "agent-attempt",
      body: "hi",
      authorKind: "agent",
      authorDisplayName: "Bot",
      nowMs: () => 10,
      authorizeAppend,
    }),
  ).rejects.toMatchObject({ statusCode: 400, code: "bad_request" });
  await expect(
    appendNamedChatMessage({
      storage: f.storage,
      workspaceId,
      shareId,
      userId: "alice",
      humanOnly: true,
      channelWireId,
      id: "spoof-name",
      body: "hi",
      authorKind: "human",
      hasAuthorDisplayName: true,
      authorDisplayName: "Owner",
      nowMs: () => 10,
      authorizeAppend,
    }),
  ).rejects.toMatchObject({ code: "share_op_rejected" });
  await expect(
    appendNamedChatMessage({
      storage: f.storage,
      workspaceId,
      shareId,
      userId: "alice",
      humanOnly: true,
      channelWireId,
      id: "spoof-user",
      body: "hi",
      authorKind: "human",
      authorUserId: "owner",
      nowMs: () => 10,
      authorizeAppend,
    }),
  ).rejects.toMatchObject({ code: "authorship_mismatch" });
  expect(f.storage.fetchLogPage({ workspaceId, sinceRelaySeq: 7, limit: 100 }).rows).toHaveLength(
    0,
  );
});

it.each([true, false])(
  "matches whole-page JSON at exact UTF-8 truncation boundaries, following=%s",
  async (following) => {
    const { storage, activity } = await fixture();
    const resolver = createShareReadQueries(storage, 100).chatResolverFor(workspaceId);
    const read = (maxResponseBytes: number) =>
      readSharedChannelPage({
        storage,
        resolver,
        workspaceId,
        shareId,
        channelWireId,
        activity,
        maxResponseBytes,
        query: new URLSearchParams(following ? "since=0" : ""),
        waiter: "reader",
        signal: new AbortController().signal,
        busyCode: "share_access_rate_limited",
        authorize: () => ({ kind: "chat", channelWireId, access: "read-only" }),
        project: ({ relaySeq, body, messageId }) => ({
          relaySeq: relaySeq + 6,
          messageId: messageId.startsWith("omitted:") ? messageId : messageId.repeat(8),
          body: body === null ? null : '📝"\\\n'.repeat(30) + body,
        }),
      });
    const page = await read(10000);
    expect(page.messages.map((m) => m.relaySeq)).toEqual(following ? [9, 13] : [13, 9]);
    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
    type Message = (typeof page.messages)[number];
    const partial = (messages: Message[], cursor = messages.at(-1)!.relaySeq) => ({
      ...page,
      messages,
      ...(following ? { nextCursor: cursor, hasMore: true } : { olderCursor: cursor }),
    });
    const [first, second] = page.messages;
    const omitted = { ...second!, body: null };
    const compact = { ...first!, body: null, messageId: "omitted:" + (first!.relaySeq - 6) };
    const minimum = bytes(partial([compact]));
    expect(await read(minimum - 1)).toEqual(partial([], first!.relaySeq - 6));
    expect(await read(minimum)).toEqual(partial([compact]));
    const truncated = partial([first!, omitted]);
    const completeWithOmission = { ...page, messages: truncated.messages };
    const boundary = bytes(truncated);
    expect(await read(boundary - 1)).toEqual(partial([first!]));
    expect(await read(boundary)).toEqual(
      bytes(completeWithOmission) <= boundary ? completeWithOmission : truncated,
    );
    const full = bytes(partial(page.messages));
    expect(await read(full - 1)).toEqual(completeWithOmission);
    expect(await read(full)).toEqual(bytes(page) <= full ? page : partial(page.messages));
    expect(await read(Math.max(full, bytes(page)))).toEqual(page);
  },
);
