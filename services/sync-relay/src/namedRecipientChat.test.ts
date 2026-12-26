import { afterEach, describe, expect, it, vi } from "vitest";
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
import { CHAT_HISTORY_WINDOWS } from "./namedRecipientChat";
import { expectHiddenChatUnseen, fileChanges, seedLog, watchWindows } from "./testing/chatHistory";
import type { SyncRelayStorage, SyncRelayShareGrantRow } from "./storage";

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

async function fixture(ownerName = "owner") {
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
  const handler = testHandler(storage, {
    lookupUserDisplayName: (userId) =>
      userId === "owner" ? ownerName : userId === "alice" ? "Alice" : userId,
    lookupVerifiedUserEmail: (userId) => `${userId}@dohc.test`,
    nowMs: () => ++clock,
    namedBrowserSessionLimits: limits,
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
  return closeTestStorages();
});

describe("named browser chat authorization and replication", () => {
  it("fits current account names into a full page and continues at the first omitted message", async () => {
    const name = "界".repeat(40);
    const f = await fixture(name);
    seedLog(
      f.storage,
      workspaceId,
      "history",
      Array.from({ length: 100 }, (_, i) =>
        chatMessageAppend(`message-${i}`, "thread-team", "x".repeat(1650), {
          authorUserId: "owner",
        }),
      ),
    );
    const read = async (url: string) => {
      const response = await f.call(url);
      expect(response.status).toBe(200);
      return (await response.json()) as {
        messages: { authorDisplayName: string; relaySeq: number; body: string | null }[];
        olderCursor: number;
      };
    };
    const first = await read(history);
    expect(first.messages.length).toBeLessThan(100);
    expect(first.messages[0]!.authorDisplayName).toBe(name);
    expect(first.olderCursor).toBeGreaterThan(7);
    const next = await read(`${history}&before=${first.olderCursor}`);
    expect(next.messages[0]!.relaySeq).toBe(first.olderCursor - 1);
    const seeded = [...first.messages, ...next.messages].filter((message) => message.relaySeq > 7);
    expect(seeded.map((message) => message.relaySeq)).toEqual(
      Array.from({ length: 100 }, (_, i) => 107 - i),
    );
    expect(seeded.every((message) => message.body === "x".repeat(1650))).toBe(true);
  });

  it("returns a conflict when a new post reuses a reply id", async () => {
    const f = await fixture();
    expect((await f.post({ threadId: "thread-team" })).status).toBe(200);
    expect((await f.post()).status).toBe(409);
  });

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

  it("shows a recipient nothing of where other chats have messages", async () => {
    const f = await fixture();
    await expectHiddenChatUnseen(f.storage, workspaceId, {
      seen: (id) => chatMessageAppend(id, "thread-team", "hello", { authorUserId: "owner" }),
      hidden: (id, pad) =>
        chatMessageAppend(id, "thread-private", "SENTINEL", { authorUserId: "owner", pad }),
      windows: CHAT_HISTORY_WINDOWS,
      read: (_page, query) => f.call(`${history}&${query}`, "reader"),
    });
  });

  it("refuses a page whose reader loses access between two windows", async () => {
    const f = await fixture();
    seedLog(f.storage, workspaceId, "files", fileChanges(2_500));
    expect(await (await f.call(history, "reader")).text()).toContain("welcome");
    const windows = watchWindows(f.storage, () =>
      f.storage.revokeShareGrant({ shareId, grantId: "read", revokedAtMs: 5 }),
    );
    const refused = await f.call(history, "reader");
    expect(refused.status).toBe(404);
    expect(await refused.text()).not.toContain("welcome");
    expect(windows).toHaveBeenCalledTimes(1);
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
