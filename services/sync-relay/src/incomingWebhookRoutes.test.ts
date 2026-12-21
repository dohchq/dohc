import { derivedRecordId } from "@dohc/automation-executor/record-ids";
import { INBOX_COLLECTION_YAML, INBOX_SCHEMA_PATH } from "@dohc/workspace-contracts/inbox";
import {
  INCOMING_WEBHOOK_DAILY_DELIVERY_CAP,
  MAX_INCOMING_WEBHOOK_BODY_BYTES,
  MAX_INCOMING_WEBHOOK_PENDING_BYTES,
  MAX_INCOMING_WEBHOOK_PENDING_COUNT,
  MAX_INCOMING_WEBHOOKS_PER_WORKSPACE,
} from "@dohc/workspace-contracts/incoming-webhooks";
import {
  AUTOMATION_SERVER_INSTALL_ID,
  AUTOMATION_SERVER_MAX_WORKSPACES,
} from "@dohc/workspace-contracts/relay";
import { UnauthorizedError, type ResolveAccountSession } from "@dohc/workspace-auth/session";
import { createHash, createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  drainIncomingWebhooksForWorkspace,
  type IncomingWebhookDrainAdapter,
} from "./incomingWebhookDrain";
import {
  fenceAccount,
  initializeAccountDeletion,
  purgeAccountRows,
} from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import { MAX_LISTED_CANVAS_LIST_FOLDERS } from "./incomingWebhookRoutes";
import { CANVAS_LIST_FOLDER_INSERT_SQL } from "./storage/canvasListFolders";
import { initializeIncomingWebhookSchema } from "./storage/incomingWebhooks";
import {
  resealWorkspaceSecrets,
  workspaceSecretKeyring,
  type WorkspaceSecretKeyring,
} from "./workspaceSecretCrypto";
import {
  closeTestStorage,
  closeTestStorages,
  countRows,
  createShare,
  inspect,
  inspectDatabase,
  jsonBody,
  LINK_KEY,
  reopenTestStorage,
  request,
  storagePath,
  testHandler,
  testStorage,
} from "./testing";

afterEach(async () => {
  await closeTestStorages();
});

const resolveDesktopOrOtherSession: ResolveAccountSession = async (req) => {
  const match = /^Bearer (user|browser|phone):([^ ]+)$/u.exec(
    req.headers.get("authorization") ?? "",
  );
  if (!match) throw new UnauthorizedError();
  const kind = match[1] === "browser" ? "browser" : match[1] === "phone" ? "phone" : "desktop";
  return {
    userId: match[2]!,
    sessionId: `${kind}:${match[2]!}`,
    expiresAtMs: Number.MAX_SAFE_INTEGER,
    clientKind: kind,
  };
};

async function setup(options?: {
  nowMs?: () => number;
  automationServerEnabled?: boolean;
  withoutLinkKey?: boolean;
}) {
  let clock = 1_760_000_000_000;
  const nowMs = options?.nowMs ?? (() => clock);
  const storage = (await testStorage()) as StorageContext;
  storage.workspaces.claim({ workspaceId: "ws-1", ownerUserId: "owner", createdAtMs: 1 });
  const automationServerEnabled = options?.automationServerEnabled ?? true;
  const handler = testHandler(storage, {
    nowMs,
    relayPublicOrigin: "https://sync.example.com",
    resolvePhoneCapableAccountSession: resolveDesktopOrOtherSession,
    ...(options?.withoutLinkKey ? { linkKey: undefined } : {}),
    ...(automationServerEnabled
      ? {
          automationServer: { label: "dohc server" },
        }
      : {}),
  });
  return {
    storage,
    handler,
    advanceMs: (delta: number) => {
      clock += delta;
    },
    setNowMs: (value: number) => {
      clock = value;
    },
  };
}

function publicHookRequest(token: string, init: RequestInit = {}): Request {
  return new Request(`https://sync.example.com/sync/hooks/${token}`, {
    method: "POST",
    ...init,
  });
}

describe("incoming webhooks relay routes and drain", () => {
  it("moves webhooks that sent to the old Inbox default to Incoming once", async () => {
    const { storage, handler } = await setup();
    const created = await handler(
      request("owner", "/sync/ws-1/webhooks", {
        ...jsonBody({ name: "Old default", collectionPath: "Incoming" }),
        method: "POST",
      }),
    );
    const { webhook } = (await created.json()) as { webhook: { webhookId: string } };
    const row = () =>
      storage.db
        .prepare(
          "SELECT collection_path, collection_id FROM sync_relay_incoming_webhooks WHERE webhook_id = ?",
        )
        .get(webhook.webhookId);
    const marker = "incoming-webhook-inbox-renamed-incoming-v1";
    // As a relay from before the rename left it: sending to Inbox/, bound to that Collection.
    storage.db
      .prepare(
        "UPDATE sync_relay_incoming_webhooks SET collection_path = 'Inbox', collection_id = 'obj-old-inbox' WHERE webhook_id = ?",
      )
      .run(webhook.webhookId);
    // A Data Collection that lives in a folder named Inbox keeps its webhook.
    const action = (await (
      await handler(
        request("owner", "/sync/ws-1/webhooks", {
          ...jsonBody({ name: "Data action", collectionPath: "Incoming" }),
          method: "POST",
        }),
      )
    ).json()) as { webhook: { webhookId: string } };
    storage.db
      .prepare(
        "UPDATE sync_relay_incoming_webhooks SET collection_path = 'Inbox', dataset_target_json = '{}' WHERE webhook_id = ?",
      )
      .run(action.webhook.webhookId);
    storage.db.prepare("DELETE FROM sync_relay_migrations WHERE migration_id = ?").run(marker);

    initializeIncomingWebhookSchema(storage.db);
    expect(row()).toEqual({ collection_path: "Incoming", collection_id: null });
    expect(
      storage.db
        .prepare("SELECT collection_path FROM sync_relay_incoming_webhooks WHERE webhook_id = ?")
        .get(action.webhook.webhookId),
    ).toEqual({ collection_path: "Inbox" });

    // Runs once: a webhook pointed at a folder named Inbox afterwards keeps it.
    storage.db
      .prepare(
        "UPDATE sync_relay_incoming_webhooks SET collection_path = 'Inbox' WHERE webhook_id = ?",
      )
      .run(webhook.webhookId);
    initializeIncomingWebhookSchema(storage.db);
    expect(row()).toEqual({ collection_path: "Inbox", collection_id: null });
  });

  it("enforces desktop-only owner auth, CRUD, one-time token reveal, rotation, and 20-webhook limit", async () => {
    const { storage, handler } = await setup();

    // Non-desktop, cookie, unauthenticated, and non-owner sessions all get opaque 404 (no workspace oracle).
    const unauth = await handler(new Request("https://sync.example.com/sync/ws-1/webhooks"));
    expect(unauth.status).toBe(404);

    const browser = await handler(
      new Request("https://sync.example.com/sync/ws-1/webhooks", {
        headers: { authorization: "Bearer browser:owner" },
      }),
    );
    expect(browser.status).toBe(404);

    const phone = await handler(
      new Request("https://sync.example.com/sync/ws-1/webhooks", {
        headers: { authorization: "Bearer phone:owner" },
      }),
    );
    expect(phone.status).toBe(404);

    const withCookie = await handler(
      new Request("https://sync.example.com/sync/ws-1/webhooks", {
        headers: {
          authorization: "Bearer user:owner",
          cookie: "dohc_session=abc",
        },
      }),
    );
    expect(withCookie.status).toBe(404);

    const otherUser = await handler(request("other-user", "/sync/ws-1/webhooks"));
    expect(otherUser.status).toBe(404);

    // `/sync/hooks/:token` matches BEFORE `/sync/:workspaceId`, and deeper `/sync/hooks/...` paths are rejected.
    const hooksGet = await handler(request("owner", "/sync/hooks/webhooks"));
    expect(hooksGet.status).toBe(405);
    const reserved = await handler(request("owner", "/sync/hooks/blobs/have", { method: "POST" }));
    expect(reserved.status).toBe(404);

    // Create returns token once; GET never returns raw token or token_hash.
    const created = await handler(
      request("owner", "/sync/ws-1/webhooks", {
        ...jsonBody({ name: "iPhone Shortcut", collectionPath: "Incoming" }),
        method: "POST",
      }),
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      ok: boolean;
      webhook: { webhookId: string; name: string; collectionPath: string; paused: boolean };
      token: string;
      endpointUrl: string;
      webhooks: unknown[];
      limit: number;
    };
    expect(createdJson.ok).toBe(true);
    expect(createdJson.token.length).toBeGreaterThanOrEqual(32);
    expect(createdJson.endpointUrl).toBe(
      `https://sync.example.com/sync/hooks/${createdJson.token}`,
    );
    expect(createdJson.limit).toBe(MAX_INCOMING_WEBHOOKS_PER_WORKSPACE);

    const listed = await handler(request("owner", "/sync/ws-1/webhooks"));
    expect(listed.status).toBe(200);
    const listedText = await listed.text();
    expect(listedText).not.toContain(createdJson.token);
    expect(listedText).not.toContain("tokenHash");
    expect(listedText).not.toContain("token_hash");

    // Rename & pause & resume.
    const webhookId = createdJson.webhook.webhookId;
    const paused = await handler(
      request("owner", `/sync/ws-1/webhooks/${webhookId}`, {
        ...jsonBody({ name: "Renamed Shortcut", paused: true }),
        method: "PATCH",
      }),
    );
    expect(paused.status).toBe(200);
    const pausedBody = (await paused.json()) as {
      webhook: { name: string; paused: boolean };
    };
    expect(pausedBody.webhook.name).toBe("Renamed Shortcut");
    expect(pausedBody.webhook.paused).toBe(true);

    // Paused webhook returns opaque 404 on public ingress.
    const pausedPost = await handler(
      publicHookRequest(createdJson.token, {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Ignored" }),
      }),
    );
    expect(pausedPost.status).toBe(404);
    expect(await pausedPost.json()).toEqual({ ok: false, error: "not found" });

    // Resume then rotate: old token immediately returns opaque 404, new token returns 202.
    const resumed = await handler(
      request("owner", `/sync/ws-1/webhooks/${webhookId}`, {
        ...jsonBody({ paused: false }),
        method: "PATCH",
      }),
    );
    expect(resumed.status).toBe(200);

    const rotated = await handler(
      request("owner", `/sync/ws-1/webhooks/${webhookId}/rotate`, { method: "POST" }),
    );
    expect(rotated.status).toBe(200);
    const rotatedJson = (await rotated.json()) as { token: string };
    expect(rotatedJson.token).not.toBe(createdJson.token);

    const oldTokenPost = await handler(
      publicHookRequest(createdJson.token, {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Stale token" }),
      }),
    );
    expect(oldTokenPost.status).toBe(404);
    expect(await oldTokenPost.json()).toEqual({ ok: false, error: "not found" });

    const newTokenPost = await handler(
      publicHookRequest(rotatedJson.token, {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Fresh token" }),
      }),
    );
    expect(newTokenPost.status).toBe(202);

    // Create up to 20 webhooks -> 21st returns 409 limit reached.
    for (let i = 1; i < MAX_INCOMING_WEBHOOKS_PER_WORKSPACE; i += 1) {
      const res = await handler(
        request("owner", "/sync/ws-1/webhooks", {
          ...jsonBody({ name: `Hook ${i}`, collectionPath: "Incoming" }),
          method: "POST",
        }),
      );
      expect(res.status).toBe(201);
    }
    const overLimit = await handler(
      request("owner", "/sync/ws-1/webhooks", {
        ...jsonBody({ name: "Hook 21", collectionPath: "Incoming" }),
        method: "POST",
      }),
    );
    expect(overLimit.status).toBe(409);

    // Delete removes webhook and makes its token return opaque 404.
    const deleted = await handler(
      request("owner", `/sync/ws-1/webhooks/${webhookId}`, { method: "DELETE" }),
    );
    expect(deleted.status).toBe(200);
    const afterDelete = await handler(
      publicHookRequest(rotatedJson.token, {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Deleted" }),
      }),
    );
    expect(afterDelete.status).toBe(404);
    expect(countRows(storagePath(storage), "sync_relay_incoming_webhooks")).toBe(
      MAX_INCOMING_WEBHOOKS_PER_WORKSPACE - 1,
    );
  });

  it("lets a form on another website read each delivery answer, but not the owner's routes", async () => {
    const { handler } = await setup();
    const created = await handler(
      request("owner", "/sync/ws-1/webhooks", {
        ...jsonBody({ name: "Waitlist", collectionPath: "Incoming" }),
        method: "POST",
      }),
    );
    expect(created.headers.get("access-control-allow-origin")).toBeNull();
    const { token } = (await created.json()) as { token: string };
    const formPost = (hookToken: string, init: RequestInit = {}) =>
      handler(
        publicHookRequest(hookToken, {
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            origin: "https://dohc.computer",
          },
          body: "email=ada%40example.com",
          ...init,
        }),
      );

    const accepted = await formPost(token);
    expect(accepted.status).toBe(202);
    expect(accepted.headers.get("access-control-allow-origin")).toBe("*");
    const unknown = await formPost("a".repeat(43));
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get("access-control-allow-origin")).toBe("*");
    const unsupported = await formPost(token, {
      headers: { "content-type": "text/html", origin: "https://dohc.computer" },
    });
    expect(unsupported.status).toBe(415);
    expect(unsupported.headers.get("access-control-allow-origin")).toBe("*");

    const listed = await handler(request("owner", "/sync/ws-1/webhooks"));
    expect(listed.status).toBe(200);
    expect(listed.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("enforces public ingress defenses: method, loop depth, opaque 404 before rate limit, content-type, streaming 256 KiB cap, allowlisted headers, idempotency, and per-endpoint burst", async () => {
    const { storage, handler } = await setup();

    const created = await handler(
      request("owner", "/sync/ws-1/webhooks", {
        ...jsonBody({ name: "Ingest", collectionPath: "Incoming" }),
        method: "POST",
      }),
    );
    const { token } = (await created.json()) as { token: string };

    // Non-POST -> 405
    const getResp = await handler(publicHookRequest(token, { method: "GET" }));
    expect(getResp.status).toBe(405);

    // Chain depth >= 4 -> 422
    const loopResp = await handler(
      publicHookRequest(token, {
        headers: {
          "content-type": "application/json",
          "x-dohc-chain-depth": "4",
        },
        body: JSON.stringify({ title: "Loop" }),
      }),
    );
    expect(loopResp.status).toBe(422);

    // Unknown / malformed token probing uses its own probe bucket and does not starve valid tokens.
    for (let i = 0; i < 40; i += 1) {
      const probe = await handler(
        publicHookRequest(`unknown_${String(i).padStart(32, "0")}`, {
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
      );
      expect(probe.status).toBe(404);
      expect(await probe.json()).toEqual({ ok: false, error: "not found" });
    }

    // Disallowed Content-Type -> 415
    const badType = await handler(
      publicHookRequest(token, {
        headers: { "content-type": "text/html" },
        body: "<h1>no</h1>",
      }),
    );
    expect(badType.status).toBe(415);

    // Oversized body > 256 KiB (with Content-Length) -> 413
    const tooLarge = await handler(
      publicHookRequest(token, {
        headers: {
          "content-type": "text/plain",
          "content-length": String(MAX_INCOMING_WEBHOOK_BODY_BYTES + 1),
        },
        body: "x".repeat(MAX_INCOMING_WEBHOOK_BODY_BYTES + 1),
      }),
    );
    expect(tooLarge.status).toBe(413);

    // Oversized streamed body without Content-Length -> 413
    const oversizedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = new Uint8Array(64 * 1024).fill(65);
        for (let i = 0; i < 5; i += 1) controller.enqueue(chunk);
        controller.close();
      },
    });
    const streamedTooLarge = await handler(
      new Request(`https://sync.example.com/sync/hooks/${token}`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: oversizedStream,
        duplex: "half",
      } as RequestInit),
    );
    expect(streamedTooLarge.status).toBe(413);

    // Valid POST strips non-allowlisted headers (Authorization, Cookie, X-Custom-Secret) and supports idempotency.
    const body = JSON.stringify({ title: "Receipt from shortcut" });
    const first = await handler(
      publicHookRequest(token, {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "idempotency-key": "evt-001",
          "x-event-type": "shortcut.capture",
          authorization: "Bearer should-be-stripped",
          cookie: "session=should-be-stripped",
          "x-api-key": "secret-should-be-stripped",
        },
        body,
      }),
    );
    expect(first.status).toBe(202);
    const firstJson = (await first.json()) as { ok: boolean; deliveryId: string };
    expect(firstJson.ok).toBe(true);
    expect(firstJson.deliveryId).toMatch(/^whd_/u);

    const storedRow = inspect(storagePath(storage), (db) =>
      db
        .prepare(
          "SELECT headers_json, payload_bytes FROM sync_relay_webhook_deliveries WHERE delivery_id = ?",
        )
        .get(firstJson.deliveryId),
    ) as { headers_json: string; payload_bytes: number };
    const storedHeaders = JSON.parse(storedRow.headers_json) as Record<string, string>;
    expect(storedHeaders["x-event-type"]).toBe("shortcut.capture");
    expect(storedHeaders["idempotency-key"]).toBe("evt-001");
    expect(storedHeaders).not.toHaveProperty("authorization");
    expect(storedHeaders).not.toHaveProperty("cookie");
    expect(storedHeaders).not.toHaveProperty("x-api-key");

    // Same Idempotency-Key + same body -> 202 deduplicated
    const replay = await handler(
      publicHookRequest(token, {
        headers: {
          "content-type": "application/json",
          "idempotency-key": "evt-001",
        },
        body,
      }),
    );
    expect(replay.status).toBe(202);
    expect(await replay.json()).toEqual({
      ok: true,
      deliveryId: firstJson.deliveryId,
      deduplicated: true,
    });

    // Same Idempotency-Key + different body -> 409 conflict
    const conflict = await handler(
      publicHookRequest(token, {
        headers: {
          "content-type": "application/json",
          "idempotency-key": "evt-001",
        },
        body: JSON.stringify({ title: "Tampered body" }),
      }),
    );
    expect(conflict.status).toBe(409);

    // Per-endpoint burst limit (30 burst) -> 429 once exhausted.
    let hit429 = false;
    for (let i = 0; i < 35; i += 1) {
      const res = await handler(
        publicHookRequest(token, {
          headers: { "content-type": "text/plain" },
          body: `msg-${i}`,
        }),
      );
      if (res.status === 429) {
        hit429 = true;
        break;
      }
      expect(res.status).toBe(202);
    }
    expect(hit429).toBe(true);
  });

  it("enforces 500/day cap with at most one daily Notice, 100 pending count, and 4 MiB pending byte budget", async () => {
    const { storage, handler, advanceMs } = await setup();

    const created = await handler(
      request("owner", "/sync/ws-1/webhooks", {
        ...jsonBody({ name: "Budget Hook", collectionPath: "Incoming" }),
        method: "POST",
      }),
    );
    const { webhook, token } = (await created.json()) as {
      webhook: { webhookId: string };
      token: string;
    };

    // Pending byte budget (4 MiB): 17 x 250 KiB -> 17th exceeds 4 MiB pending bytes!
    const largeChunk = "a".repeat(250 * 1024);
    let pendingBytesHit = false;
    for (let i = 0; i < 20; i += 1) {
      advanceMs(5_000); // refill token bucket
      const res = await handler(
        publicHookRequest(token, {
          headers: { "content-type": "text/plain" },
          body: largeChunk,
        }),
      );
      if (res.status === 429) {
        const json = (await res.json()) as { error: string };
        expect(json.error).toContain(String(MAX_INCOMING_WEBHOOK_PENDING_BYTES));
        pendingBytesHit = true;
        break;
      }
      expect(res.status).toBe(202);
    }
    expect(pendingBytesHit).toBe(true);

    // Clear those large pending deliveries directly as settled so we can test pending count (100) and daily cap (500).
    storage.db
      .prepare(
        "UPDATE sync_relay_webhook_deliveries SET state = 'settled', payload_blob = NULL, payload_bytes = 0, storage_bytes = 0 WHERE webhook_id = ?",
      )
      .run(webhook.webhookId);

    // Pending count cap (100): enqueue 100 small pending deliveries -> 101st returns 429 naming 100!
    for (let i = 0; i < MAX_INCOMING_WEBHOOK_PENDING_COUNT; i += 1) {
      advanceMs(5_000);
      const res = await handler(
        publicHookRequest(token, {
          headers: { "content-type": "text/plain" },
          body: `small-${i}`,
        }),
      );
      expect(res.status).toBe(202);
    }
    advanceMs(5_000);
    const overPendingCount = await handler(
      publicHookRequest(token, {
        headers: { "content-type": "text/plain" },
        body: "small-overflow",
      }),
    );
    expect(overPendingCount.status).toBe(429);
    expect(((await overPendingCount.json()) as { error: string }).error).toContain(
      String(MAX_INCOMING_WEBHOOK_PENDING_COUNT),
    );

    // Simulate 500 deliveries already received today (keeping one with idempotency key to prove retry still works!).
    const baseMs = 1_760_054_400_000; // Clean UTC day boundary
    const { handler: cappedHandler, storage: cappedStorage } = await setup({
      nowMs: () => baseMs + 10_000,
    });
    const created2 = await cappedHandler(
      request("owner", "/sync/ws-1/webhooks", {
        ...jsonBody({ name: "Daily Cap Hook", collectionPath: "Incoming" }),
        method: "POST",
      }),
    );
    expect(created2.status).toBe(201);
    const { webhook: wh2, token: tok2 } = (await created2.json()) as {
      webhook: { webhookId: string };
      token: string;
    };
    const insert = cappedStorage.db.prepare(
      `INSERT INTO sync_relay_webhook_deliveries (
         delivery_id, webhook_id, workspace_id, delivery_key, payload_sha256, content_type,
         headers_json, payload_blob, payload_bytes, storage_bytes, state, created_at_ms, updated_at_ms
       ) VALUES (?, ?, 'ws-1', ?, ?, 'text/plain', '{}', NULL, 0, 0, 'settled', ?, ?)`,
    );
    for (let i = 0; i < INCOMING_WEBHOOK_DAILY_DELIVERY_CAP; i += 1) {
      insert.run(
        `whd_cap_${String(i).padStart(6, "0")}`,
        wh2.webhookId,
        i === 0 ? "retry-key" : null,
        "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9",
        baseMs + i,
        baseMs + i,
      );
    }

    // Idempotency retry STILL succeeds at 500/day cap!
    const retryAtCap = await cappedHandler(
      publicHookRequest(tok2, {
        headers: { "content-type": "text/plain", "idempotency-key": "retry-key" },
        body: "hello world",
      }),
    );
    expect(retryAtCap.status).toBe(202);
    expect(await retryAtCap.json()).toEqual({
      ok: true,
      deliveryId: "whd_cap_000000",
      deduplicated: true,
    });

    // Two new deliveries past 500/day both return 429, and record strictly ONE Notice naming 500 deliveries/day.
    const cap1 = await cappedHandler(
      publicHookRequest(tok2, {
        headers: { "content-type": "text/plain" },
        body: "one too many",
      }),
    );
    expect(cap1.status).toBe(429);
    const cap2 = await cappedHandler(
      publicHookRequest(tok2, {
        headers: { "content-type": "text/plain" },
        body: "two too many",
      }),
    );
    expect(cap2.status).toBe(429);

    const notices = inspect(storagePath(cappedStorage), (db) =>
      db
        .prepare(
          "SELECT body FROM sync_relay_notices WHERE workspace_id = ? AND recipient_user_id = ?",
        )
        .all("ws-1", "owner"),
    ) as Array<{ body: string }>;
    const capNotices = notices.filter((n) => n.body.includes("500 deliveries/day"));
    expect(capNotices).toHaveLength(1);
  });

  it("drains deliveries under host generation fence, lazily initializes Incoming, quarantines payload, survives handover crash idempotently, releases usage bytes, auto-pauses on View share, and purges on account deletion", async () => {
    const { storage, handler } = await setup({ automationServerEnabled: true });

    const created = await handler(
      request("owner", "/sync/ws-1/webhooks", {
        ...jsonBody({ name: "Phone Capture", collectionPath: "Incoming" }),
        method: "POST",
      }),
    );
    expect(created.status).toBe(201);
    const { webhook, token } = (await created.json()) as {
      webhook: { webhookId: string };
      token: string;
    };

    const hostState = storage.readAutomationHost({
      workspaceId: "ws-1",
      ownerUserId: "owner",
      server: { label: "dohc server" },
      nowMs: 1_760_000_000_000,
    });
    expect(hostState.host?.installId).toBe(AUTOMATION_SERVER_INSTALL_ID);
    const generation1 = hostState.host!.generation;

    // Enqueue a payload with hostile triple backticks and frontmatter-like lines to prove quarantine.
    const hostilePayload = JSON.stringify({
      title: "Lunch receipt",
      note: "```\n---\nStatus: Archived\n---\n```",
    });
    const post = await handler(
      publicHookRequest(token, {
        headers: {
          "content-type": "application/json",
          "x-event-type": "ios.shortcut",
        },
        body: hostilePayload,
      }),
    );
    expect(post.status).toBe(202);
    const { deliveryId } = (await post.json()) as { deliveryId: string };

    const usageBeforeDrain = inspect(storagePath(storage), (db) =>
      db
        .prepare("SELECT usage_bytes FROM sync_relay_workspace_usage WHERE workspace_id = ?")
        .get("ws-1"),
    ) as { usage_bytes: number };

    const files = new Map<string, { objectId: string; text: string }>();
    const recordsById = new Map<string, string>();
    const writeCalls: Array<{ path: string; author: unknown; requestId?: string }> = [];
    const onWritten = vi.fn();

    const makeAdapter = (options?: {
      simulateCrashAfterWrite?: boolean;
    }): IncomingWebhookDrainAdapter => ({
      getActiveVersion: async () => ({ id: "ver-main" }),
      listTextFilePage: async ({ under, limit }) => ({
        files: [...files.keys()]
          .filter((path) => path.startsWith(`${under}/`))
          .slice(0, limit)
          .map((path) => ({ path })),
      }),
      readTextFile: async ({ path }) => files.get(path) ?? null,
      writeTextFile: async ({ path, text, author, requestId }) => {
        writeCalls.push({ path, author, ...(requestId ? { requestId } : {}) });
        const objectId = files.get(path)?.objectId ?? `obj_${files.size + 1}`;
        files.set(path, { objectId, text });
        const idMatch = /^id:\s*([^\r\n]+)/mu.exec(text);
        if (idMatch) recordsById.set(idMatch[1]!.trim(), path);
        if (options?.simulateCrashAfterWrite && path !== INBOX_SCHEMA_PATH) {
          throw new Error("Simulated crash right after engine write");
        }
        return { objectId };
      },
      getCollectionRecord: async ({ recordId }) => {
        if (options?.simulateCrashAfterWrite && recordsById.has(recordId)) {
          throw new Error("Simulated crashed engine before settle");
        }
        const path = recordsById.get(recordId);
        if (!path) throw new Error("record_not_found");
        return { record: { path } };
      },
    });

    // Generation 1 writes Inbox/collection.yaml + record, then crashes before settling.
    await drainIncomingWebhooksForWorkspace({
      storage,
      workspaceId: "ws-1",
      ownerUserId: "owner",
      adapter: makeAdapter({ simulateCrashAfterWrite: true }),
      currentGeneration: () => generation1,
      nowMs: () => 1_760_000_010_000,
      hold: () => () => undefined,
      onWritten,
      onError: () => undefined,
    });

    // Also simulate a SIGKILL leaving the row in state='accepted' under generation 1 so gen 2 must reclaim it.
    storage.db
      .prepare(
        "UPDATE sync_relay_webhook_deliveries SET state = 'accepted', accepted_by = ?, accepted_generation = ? WHERE delivery_id = ?",
      )
      .run(AUTOMATION_SERVER_INSTALL_ID, generation1, deliveryId);

    expect(files.get(INBOX_SCHEMA_PATH)?.text).toBe(INBOX_COLLECTION_YAML);
    const expectedRecordId = derivedRecordId(`webhook:${deliveryId}`);
    const writtenPath = recordsById.get(expectedRecordId);
    expect(writtenPath).toBeTruthy();
    const writtenText = files.get(writtenPath!)!.text;
    expect(writtenText).toContain(`id: ${expectedRecordId}`);
    expect(writtenText).toContain("Source: webhook");
    expect(writtenText).toContain("Kind: webhook");
    expect(writtenText).toContain("Status: New");
    // Hostile triple-backtick sequence is fenced with a longer fence (`~~~~` or 4+ backticks) so payload cannot escape!
    expect(writtenText).toMatch(/(````|~~~~)json/u);

    // Author provenance has kind: "automation", automationId: "webhook:<id>", onBehalfOf: "owner", depth: 0.
    const recordWrite = writeCalls.find((call) => call.path === writtenPath);
    expect(recordWrite?.author).toEqual({
      kind: "automation",
      automationId: `webhook:${webhook.webhookId}`,
      onBehalfOf: "owner",
      depth: 0,
    });

    // Generation 2 handover reclaims accepted delivery and settles WITHOUT writing a duplicate file!
    const generation2 = generation1 + 1;
    storage.db
      .prepare("UPDATE sync_relay_automation_hosts SET generation = ? WHERE workspace_id = ?")
      .run(generation2, "ws-1");
    const writeCountBeforeHandover = writeCalls.length;
    const drainGen2 = await drainIncomingWebhooksForWorkspace({
      storage,
      workspaceId: "ws-1",
      ownerUserId: "owner",
      adapter: makeAdapter(),
      currentGeneration: () => generation2,
      nowMs: () => 1_760_000_020_000,
      hold: () => () => undefined,
      onWritten,
      onError: () => undefined,
    });
    expect(drainGen2.settled).toBe(1);
    expect(writeCalls.length).toBe(writeCountBeforeHandover); // Zero duplicate writes!
    expect(onWritten).toHaveBeenCalled();

    // Settled delivery immediately clears payload_blob + storage_bytes and reduces sync_relay_workspace_usage!
    const settledRow = inspect(storagePath(storage), (db) =>
      db
        .prepare(
          "SELECT state, payload_blob, payload_bytes, storage_bytes, record_path FROM sync_relay_webhook_deliveries WHERE delivery_id = ?",
        )
        .get(deliveryId),
    ) as {
      state: string;
      payload_blob: unknown;
      payload_bytes: number;
      storage_bytes: number;
      record_path: string;
    };
    expect(settledRow.state).toBe("settled");
    expect(settledRow.payload_blob).toBeNull();
    expect(settledRow.payload_bytes).toBe(0);
    expect(settledRow.storage_bytes).toBe(0);
    expect(settledRow.record_path).toBe(writtenPath);

    const usageAfterDrain = inspect(storagePath(storage), (db) =>
      db
        .prepare("SELECT usage_bytes FROM sync_relay_workspace_usage WHERE workspace_id = ?")
        .get("ws-1"),
    ) as { usage_bytes: number };
    expect(usageAfterDrain.usage_bytes).toBeLessThan(usageBeforeDrain.usage_bytes);

    // Enqueue a second pending delivery, then create a View share covering Inbox -> atomically auto-pauses webhook & zeroes pending payload!
    const post2 = await handler(
      publicHookRequest(token, {
        headers: { "content-type": "text/plain" },
        body: "Queued before View share",
      }),
    );
    expect(post2.status).toBe(202);
    const { deliveryId: delivery2Id } = (await post2.json()) as { deliveryId: string };

    await createShare(handler, "owner", "ws-1", {
      recipientUserId: "viewer-1",
      paths: ["Incoming"],
      access: "view",
    });

    const listedAfterShare = storage.incomingWebhooks.list("ws-1");
    expect(listedAfterShare[0]?.paused).toBe(true);
    expect(listedAfterShare[0]?.pauseReason).toMatch(/shared/iu);

    const pausedDelivery2 = inspect(storagePath(storage), (db) =>
      db
        .prepare(
          "SELECT state, payload_blob, storage_bytes FROM sync_relay_webhook_deliveries WHERE delivery_id = ?",
        )
        .get(delivery2Id),
    ) as { state: string; payload_blob: unknown; storage_bytes: number };
    expect(pausedDelivery2.state).toBe("paused");
    expect(pausedDelivery2.payload_blob).toBeNull();
    expect(pausedDelivery2.storage_bytes).toBe(0);

    // Attempting to resume while View share is active fails with 409!
    const resumeWhileShared = await handler(
      request("owner", `/sync/ws-1/webhooks/${webhook.webhookId}`, {
        ...jsonBody({ paused: false }),
        method: "PATCH",
      }),
    );
    expect(resumeWhileShared.status).toBe(409);

    // Account deletion purges all webhook definitions and deliveries automatically.
    initializeAccountDeletion(storage, LINK_KEY);
    const fenced = fenceAccount(storage, LINK_KEY, "owner", "owner@dohc.test");
    expect(fenced.manifest).not.toBeNull();
    purgeAccountRows(storage, "owner", "owner@dohc.test", fenced.manifest!);
    expect(countRows(storagePath(storage), "sync_relay_incoming_webhooks")).toBe(0);
    expect(countRows(storagePath(storage), "sync_relay_webhook_deliveries")).toBe(0);
  });

  it("pauses instead of turning a person's own Incoming folder into a Collection", async () => {
    const { storage, handler } = await setup();
    const created = await handler(
      request("owner", "/sync/ws-1/webhooks", {
        ...jsonBody({ name: "Shortcut", collectionPath: "Incoming" }),
        method: "POST",
      }),
    );
    expect(created.status).toBe(201);
    const { token } = (await created.json()) as { token: string };
    const host = storage.readAutomationHost({
      workspaceId: "ws-1",
      ownerUserId: "owner",
      server: { label: "dohc server" },
      nowMs: 1_760_000_000_000,
    }).host!;
    const post = await handler(
      publicHookRequest(token, { headers: { "content-type": "text/plain" }, body: "hello" }),
    );
    expect(post.status).toBe(202);

    const writes: string[] = [];
    const adapter: IncomingWebhookDrainAdapter = {
      getActiveVersion: async () => ({ id: "main" }),
      listTextFilePage: async ({ under }) => ({
        files: under === "Incoming" ? [{ path: "Incoming/my-notes.md" }] : [],
      }),
      readTextFile: async () => null,
      writeTextFile: async ({ path }) => {
        writes.push(path);
        return { objectId: "obj" };
      },
      getCollectionRecord: async () => {
        throw new Error("not_found");
      },
    };
    await drainIncomingWebhooksForWorkspace({
      storage,
      workspaceId: "ws-1",
      ownerUserId: "owner",
      leaseId: "lease-own-folder",
      adapter,
      currentGeneration: () => host.generation,
      nowMs: () => 1_760_000_001_000,
      hold: () => () => undefined,
      onWritten: () => undefined,
      onError: () => undefined,
    });

    expect(writes).toEqual([]);
    const [listed] = storage.incomingWebhooks.list("ws-1");
    expect(listed?.paused).toBe(true);
    expect(listed?.pauseReason).toBe(
      "Paused because a folder named Incoming already exists and is not a Collection. Rename it, then resume this webhook.",
    );
    const notices = inspect(storagePath(storage), (db) =>
      db
        .prepare(
          "SELECT title, body, target_json FROM sync_relay_notices WHERE workspace_id = ? AND recipient_user_id = ?",
        )
        .all("ws-1", "owner"),
    ) as Array<{ title: string; body: string; target_json: string }>;
    expect(notices).toEqual([
      {
        title: 'Incoming webhook "Shortcut" paused',
        body: "You already have a folder named Incoming, so dohc left it alone. What this webhook received was not saved. Rename the folder, resume the webhook in Settings > Automations, then send it again.",
        target_json: JSON.stringify({ path: "Incoming" }),
      },
    ]);
  });

  it.each([
    {
      cause: "is gone",
      schema: null,
      reason: "Paused because the target Collection no longer exists.",
      body: 'The Collection "Leads" was deleted, renamed or moved, so this webhook stopped. What this webhook received was not saved. Move the Collection back and resume the webhook in Settings > Automations, or create a new webhook for it and give the sender its new address. Then send it again.',
    },
    {
      cause: "was replaced",
      schema: { objectId: "obj_another_leads", text: "id: col_other\nname: Leads\n" },
      reason: "Paused because the target Collection was replaced or moved.",
      body: 'The Collection "Leads" was replaced by a different one, so this webhook stopped. What this webhook received was not saved. Move the original back and resume the webhook in Settings > Automations, or create a new webhook for the new one and give the sender its new address. Then send it again.',
    },
  ])(
    "tells the owner when its Collection $cause, since what it received is dropped",
    async ({ schema, reason, body }) => {
      const { storage, handler } = await setup();
      const bytes = new TextEncoder().encode("id: col_leads\nname: Leads\n");
      const sha = createHash("sha256").update(bytes).digest("hex");
      storage.putBlob({ workspaceId: "ws-1", sha256: sha, content: bytes, createdAtMs: 1_000 });
      storage.appendLogBatch({
        workspaceId: "ws-1",
        originId: "owner-origin",
        ops: [
          {
            originSeq: 0,
            opKind: "moment.append",
            payloadJson: JSON.stringify({
              versionId: "main",
              objectId: "obj_leads",
              momentId: "mom_leads",
              operation: "write",
              path: "Leads/collection.yaml",
              payloadAfterPath: "Leads/collection.yaml",
              payloadAfterBlobSha256: sha,
              payloadAfterContentKind: "text",
              payloadAfterByteLength: bytes.byteLength,
              recordedAtMs: 1_000,
            }),
            recordedAtMs: 1_000,
          },
        ],
      });
      const created = await handler(
        request("owner", "/sync/ws-1/webhooks", {
          ...jsonBody({ name: "Shortcut", collectionPath: "Leads" }),
          method: "POST",
        }),
      );
      expect(created.status, await created.clone().text()).toBe(201);
      const { token } = (await created.json()) as { token: string };
      const host = storage.readAutomationHost({
        workspaceId: "ws-1",
        ownerUserId: "owner",
        server: { label: "dohc server" },
        nowMs: 1_760_000_000_000,
      }).host!;
      for (const text of ["first", "second"]) {
        const post = await handler(
          publicHookRequest(token, { headers: { "content-type": "text/plain" }, body: text }),
        );
        expect(post.status).toBe(202);
      }

      const writes: string[] = [];
      const drain = () =>
        drainIncomingWebhooksForWorkspace({
          storage,
          workspaceId: "ws-1",
          ownerUserId: "owner",
          leaseId: "lease-collection-gone",
          adapter: {
            getActiveVersion: async () => ({ id: "main" }),
            listTextFilePage: async () => ({ files: [] }),
            readTextFile: async ({ path }) => (path === "Leads/collection.yaml" ? schema : null),
            writeTextFile: async ({ path }) => {
              writes.push(path);
              return { objectId: "obj" };
            },
            getCollectionRecord: async () => {
              throw new Error("not_found");
            },
          },
          currentGeneration: () => host.generation,
          nowMs: () => 1_760_000_001_000,
          hold: () => () => undefined,
          onWritten: () => undefined,
          onError: () => undefined,
        });
      await drain();
      await drain();

      expect(writes).toEqual([]);
      const [listed] = storage.incomingWebhooks.list("ws-1");
      expect(listed?.paused).toBe(true);
      expect(listed?.pauseReason).toBe(reason);
      // One Notice for the pause, not one per dropped delivery. Its id says
      // it is a pause, so the owner's Open goes to Settings › Automations.
      const notices = inspect(storagePath(storage), (db) =>
        db
          .prepare(
            "SELECT notice_id, title, body, target_json FROM sync_relay_notices WHERE workspace_id = ? AND recipient_user_id = ?",
          )
          .all("ws-1", "owner"),
      ) as Array<{ notice_id: string; title: string; body: string; target_json: string }>;
      expect(notices).toEqual([
        {
          notice_id: expect.stringMatching(/^incoming-webhook-paused:/),
          title: 'Incoming webhook "Shortcut" paused',
          body,
          target_json: JSON.stringify({ path: "Leads" }),
        },
      ]);
    },
  );

  it("refuses in-flight webhook ops atomically at log admission when a concurrent View share arrives", async () => {
    const { storage, handler } = await setup();
    const created = await handler(
      request("owner", "/sync/ws-1/webhooks", {
        ...jsonBody({ name: "Race Hook", collectionPath: "Incoming" }),
        method: "POST",
      }),
    );
    expect(created.status).toBe(201);
    const { webhook, token } = (await created.json()) as {
      webhook: { webhookId: string };
      token: string;
    };
    const host = storage.readAutomationHost({
      workspaceId: "ws-1",
      ownerUserId: "owner",
      server: { label: "dohc server" },
      nowMs: 1_760_000_000_000,
    }).host!;

    const post = await handler(
      publicHookRequest(token, {
        headers: { "content-type": "text/plain" },
        body: "TOP_SECRET_IN_FLIGHT_PAYLOAD",
      }),
    );
    expect(post.status).toBe(202);
    const { deliveryId } = (await post.json()) as { deliveryId: string };

    // Simulate a View share being created DURING await adapter.writeTextFile.
    let writtenPath = "";
    let writtenMarkdown = "";
    let viewerShareId = "";
    const onWritten = vi.fn();
    const adapter: IncomingWebhookDrainAdapter = {
      getActiveVersion: async () => ({ id: "main" }),
      listTextFilePage: async () => ({ files: [] }),
      readTextFile: async ({ path }) =>
        path === INBOX_SCHEMA_PATH ? { objectId: "obj_inbox", text: INBOX_COLLECTION_YAML } : null,
      writeTextFile: async ({ path, text }) => {
        writtenPath = path;
        writtenMarkdown = text;
        viewerShareId = await createShare(handler, "owner", "ws-1", {
          recipientUserId: "viewer-race",
          paths: ["Incoming"],
          access: "view",
        });
        return { objectId: "obj_record_1" };
      },
      getCollectionRecord: async () => {
        throw new Error("not_found");
      },
    };

    const raceResult = await drainIncomingWebhooksForWorkspace({
      storage,
      workspaceId: "ws-1",
      ownerUserId: "owner",
      leaseId: "lease-race-1",
      adapter,
      currentGeneration: () => host.generation,
      nowMs: () => 1_760_000_001_000,
      hold: () => () => undefined,
      onWritten,
      onError: () => undefined,
    });
    expect(raceResult.settled).toBe(0);
    expect(raceResult.progressed).toBe(true);
    expect(onWritten).not.toHaveBeenCalled();

    // Even if the replica subsequently replicates the written op through POST /sync/:workspaceId/log,
    // appendLogBatch marks it `relay_admission = 'departed'` atomically under BEGIN IMMEDIATE:
    // - HTTP push response omits `refusals` (hosted.rs:187)
    // - Owner pull GET /sync/ws-1/log returns the exact `moment.append` op (no OriginDiverged in relay.rs:6309)
    // - ZERO rows enter sync_relay_current_files or sync_relay_object_moments
    // - View share recipient gets ZERO ops on /sync/shares/:shareId/log and 404 on /sync/shares/:shareId/blobs/:sha!
    const blobBytes = new TextEncoder().encode(writtenMarkdown);
    const blobSha = createHash("sha256").update(blobBytes).digest("hex");
    storage.putBlob({
      workspaceId: "ws-1",
      sha256: blobSha,
      content: blobBytes,
      createdAtMs: 1_760_000_002_000,
    });
    const momentPayloadObj = {
      versionId: "main",
      objectId: "obj_record_1",
      momentId: "mom_webhook_race_1",
      operation: "write",
      path: writtenPath,
      payloadAfterPath: writtenPath,
      payloadAfterBlobSha256: blobSha,
      payloadAfterContentKind: "text",
      payloadAfterByteLength: blobBytes.byteLength,
      recordedAtMs: 1_760_000_002_000,
      authors: [
        {
          kind: "automation",
          automationId: `webhook:${webhook.webhookId}`,
          onBehalfOf: "owner",
          depth: 0,
        },
      ],
    };
    const pushReq = () =>
      request("owner", "/sync/ws-1/log", {
        ...jsonBody({
          originId: "automation-server-origin",
          ops: [
            {
              originSeq: 0,
              opKind: "moment.append",
              payload: momentPayloadObj,
              recordedAtMs: 1_760_000_002_000,
            },
          ],
        }),
        method: "POST",
      });
    const firstPushResp = await handler(pushReq());
    expect(firstPushResp.status).toBe(200);
    const firstPushJson = (await firstPushResp.json()) as Record<string, unknown>;
    expect(firstPushJson.inserted).toBe(1);
    expect(firstPushJson).not.toHaveProperty("refusals");

    const logRow = inspect(storagePath(storage), (db) =>
      db
        .prepare(
          "SELECT op_kind, relay_admission FROM sync_relay_log WHERE workspace_id = ? AND origin_id = ? AND origin_seq = 0",
        )
        .get("ws-1", "automation-server-origin"),
    ) as { op_kind: string; relay_admission: string };
    expect(logRow.op_kind).toBe("moment.append");
    expect(logRow.relay_admission).toBe("departed");

    // Pulling from the owner/replica log returns the matching `moment.append` coordinate so replica.sync() advances without OriginDiverged!
    const replicaPullResp = await handler(
      request("owner", "/sync/ws-1/log?since=0&limit=100&includeReferences=false"),
    );
    expect(replicaPullResp.status).toBe(200);
    const replicaPullJson = (await replicaPullResp.json()) as {
      ops: Array<{ originId: string; originSeq: number; opKind: string; recordedAtMs: number }>;
      nextCursor: number;
    };
    expect(replicaPullJson.ops).toHaveLength(1);
    expect(replicaPullJson.ops[0]).toMatchObject({
      originId: "automation-server-origin",
      originSeq: 0,
      opKind: "moment.append",
      recordedAtMs: 1_760_000_002_000,
    });
    expect(replicaPullJson.nextCursor).toBeGreaterThan(0);

    // Zero rows in current_files or object_moments, AND View share recipient sees ZERO ops and 404 for the blob!
    const currentFile = inspect(storagePath(storage), (db) =>
      db
        .prepare("SELECT 1 FROM sync_relay_current_files WHERE workspace_id = ? AND path = ?")
        .get("ws-1", writtenPath),
    );
    expect(currentFile).toBeUndefined();

    const viewerLogResp = await handler(
      request(
        "viewer-race",
        `/sync/shares/${encodeURIComponent(viewerShareId)}/log?since=0&limit=100`,
      ),
    );
    expect(viewerLogResp.status).toBe(200);
    const viewerLogJson = (await viewerLogResp.json()) as { ops: unknown[] };
    expect(viewerLogJson.ops).toEqual([]);

    const viewerBlobResp = await handler(
      request("viewer-race", `/sync/shares/${encodeURIComponent(viewerShareId)}/blobs/${blobSha}`),
    );
    expect(viewerBlobResp.status).toBe(404);

    // Retrying the exact same departed op over HTTP is idempotent and also omits `refusals`.
    const retryPushResp = await handler(pushReq());
    expect(retryPushResp.status).toBe(200);
    const retryPushJson = (await retryPushResp.json()) as Record<string, unknown>;
    expect(retryPushJson.skipped).toBe(1);
    expect(retryPushJson.inserted).toBe(0);
    expect(retryPushJson).not.toHaveProperty("refusals");

    const row = inspect(storagePath(storage), (db) =>
      db
        .prepare(
          "SELECT state, payload_blob FROM sync_relay_webhook_deliveries WHERE delivery_id = ?",
        )
        .get(deliveryId),
    ) as { state: string; payload_blob: unknown };
    expect(row.state).toBe("paused");
    expect(row.payload_blob).toBeNull();

    // Also prove the post-write / pre-sync share race: share commits AFTER writeTextFile finishes
    // and BEFORE sync() runs; drain waits for sync + publication check and NEVER marks the delivery 'settled'!
    const { storage: storage2, handler: handler2 } = await setup();
    const created2 = await handler2(
      request("owner", "/sync/ws-1/webhooks", {
        ...jsonBody({ name: "Pre-Sync Race Hook", collectionPath: "Incoming" }),
        method: "POST",
      }),
    );
    const { webhook: wh2, token: tok2 } = (await created2.json()) as {
      webhook: { webhookId: string };
      token: string;
    };
    const host2 = storage2.readAutomationHost({
      workspaceId: "ws-1",
      ownerUserId: "owner",
      server: { label: "dohc server" },
      nowMs: 1_760_000_000_000,
    }).host!;
    const post2 = await handler2(
      publicHookRequest(tok2, {
        headers: { "content-type": "text/plain" },
        body: "SHARED_BEFORE_SYNC_PAYLOAD",
      }),
    );
    const { deliveryId: delivery2Id } = (await post2.json()) as { deliveryId: string };
    let path2 = "";
    let text2 = "";
    const adapter2: IncomingWebhookDrainAdapter = {
      getActiveVersion: async () => ({ id: "main" }),
      listTextFilePage: async () => ({ files: [] }),
      readTextFile: async ({ path }) =>
        path === INBOX_SCHEMA_PATH
          ? { objectId: "obj_inbox_2", text: INBOX_COLLECTION_YAML }
          : null,
      writeTextFile: async ({ path, text }) => {
        path2 = path;
        text2 = text;
        return { objectId: "obj_rec_2" };
      },
      getCollectionRecord: async () => {
        throw new Error("not_found");
      },
    };
    const preSyncDrain = await drainIncomingWebhooksForWorkspace({
      storage: storage2,
      workspaceId: "ws-1",
      ownerUserId: "owner",
      leaseId: "lease-presync-1",
      adapter: adapter2,
      currentGeneration: () => host2.generation,
      nowMs: () => 1_760_000_010_000,
      hold: () => () => undefined,
      sync: async () => {
        // View share commits RIGHT BEFORE replica push arrives at POST /log!
        await createShare(handler2, "owner", "ws-1", {
          recipientUserId: "viewer-presync",
          paths: ["Incoming"],
          access: "view",
        });
        const bytes = new TextEncoder().encode(text2);
        const sha = createHash("sha256").update(bytes).digest("hex");
        storage2.putBlob({
          workspaceId: "ws-1",
          sha256: sha,
          content: bytes,
          createdAtMs: 1_760_000_011_000,
        });
        const resp = await handler2(
          request("owner", "/sync/ws-1/log", {
            ...jsonBody({
              originId: "automation-server-origin",
              ops: [
                {
                  originSeq: 0,
                  opKind: "moment.append",
                  payload: {
                    versionId: "main",
                    objectId: "obj_rec_2",
                    momentId: "mom_presync_1",
                    operation: "write",
                    path: path2,
                    payloadAfterPath: path2,
                    payloadAfterBlobSha256: sha,
                    payloadAfterContentKind: "text",
                    payloadAfterByteLength: bytes.byteLength,
                    recordedAtMs: 1_760_000_011_000,
                    authors: [
                      {
                        kind: "automation",
                        automationId: `webhook:${wh2.webhookId}`,
                        onBehalfOf: "owner",
                        depth: 0,
                      },
                    ],
                  },
                  recordedAtMs: 1_760_000_011_000,
                },
              ],
            }),
            method: "POST",
          }),
        );
        expect(resp.status).toBe(200);
        expect(await resp.json()).not.toHaveProperty("refusals");
        // Simulate replica.sync()'s pull phase after push: exact matching moment.append comes back so pull advances without OriginDiverged.
        const pullResp = await handler2(
          request("owner", "/sync/ws-1/log?since=0&limit=100&includeReferences=false"),
        );
        expect(pullResp.status).toBe(200);
        const pullJson = (await pullResp.json()) as {
          ops: Array<{ opKind: string; originId: string; originSeq: number }>;
        };
        expect(pullJson.ops).toHaveLength(1);
        expect(pullJson.ops[0]).toMatchObject({
          opKind: "moment.append",
          originId: "automation-server-origin",
          originSeq: 0,
        });
      },
      isRecordPublished: (recordPath) =>
        storage2.currentFileObjectId({
          workspaceId: "ws-1",
          versionId: "main",
          path: recordPath,
        }) !== undefined,
      onWritten: () => undefined,
      onError: () => undefined,
    });
    expect(preSyncDrain.settled).toBe(0);
    expect(
      storage2.currentFileObjectId({ workspaceId: "ws-1", versionId: "main", path: path2 }),
    ).toBeUndefined();
    const delivery2Row = inspect(storagePath(storage2), (db) =>
      db
        .prepare(
          "SELECT state, payload_blob FROM sync_relay_webhook_deliveries WHERE delivery_id = ?",
        )
        .get(delivery2Id),
    ) as { state: string; payload_blob: unknown };
    expect(delivery2Row.state).toBe("paused");
    expect(delivery2Row.payload_blob).toBeNull();
  });

  it("recovers accepted deliveries after a same-generation relay restart without writing duplicates", async () => {
    const { storage, handler } = await setup();
    const created = await handler(
      request("owner", "/sync/ws-1/webhooks", {
        ...jsonBody({ name: "Restart Hook", collectionPath: "Incoming" }),
        method: "POST",
      }),
    );
    expect(created.status).toBe(201);
    const { token } = (await created.json()) as { token: string };
    const host = storage.readAutomationHost({
      workspaceId: "ws-1",
      ownerUserId: "owner",
      server: { label: "dohc server" },
      nowMs: 1_760_000_000_000,
    }).host!;

    const post = await handler(
      publicHookRequest(token, {
        headers: { "content-type": "text/plain" },
        body: "Survives SIGKILL at same generation",
      }),
    );
    expect(post.status).toBe(202);
    const { deliveryId } = (await post.json()) as { deliveryId: string };

    const files = new Map<string, { objectId: string; text: string }>();
    files.set(INBOX_SCHEMA_PATH, { objectId: "obj_inbox", text: INBOX_COLLECTION_YAML });
    const recordsById = new Map<string, string>();
    let writes = 0;

    // Simulate process 1 claiming delivery at generation G with lease-1, writing the record, then getting SIGKILLed.
    const claimed1 = storage.incomingWebhooks.claimNextDelivery({
      workspaceId: "ws-1",
      ownerUserId: "owner",
      installId: AUTOMATION_SERVER_INSTALL_ID,
      generation: host.generation,
      leaseId: "1:old-process-lease",
      nowMs: 1_760_000_001_000,
    });
    expect(claimed1?.deliveryId).toBe(deliveryId);
    const recordId = derivedRecordId(`webhook:${deliveryId}`);
    recordsById.set(recordId, "Incoming/2026-11-23-existing.md");

    // Process 2 starts at the EXACT SAME generation (no generation bump!) with a new leaseId.
    const adapter: IncomingWebhookDrainAdapter = {
      getActiveVersion: async () => ({ id: "main" }),
      listTextFilePage: async () => ({ files: [] }),
      readTextFile: async ({ path }) => files.get(path) ?? null,
      writeTextFile: async ({ path, text }) => {
        writes += 1;
        files.set(path, { objectId: `obj_${writes}`, text });
        return { objectId: `obj_${writes}` };
      },
      getCollectionRecord: async ({ recordId: id }) => {
        const p = recordsById.get(id);
        if (!p) throw new Error("not_found");
        return { record: { path: p } };
      },
    };
    const restartDrain = await drainIncomingWebhooksForWorkspace({
      storage,
      workspaceId: "ws-1",
      ownerUserId: "owner",
      leaseId: "1:restarted-process-lease",
      adapter,
      currentGeneration: () => host.generation,
      nowMs: () => 1_760_000_002_000,
      hold: () => () => undefined,
      onWritten: () => undefined,
      onError: () => undefined,
    });
    expect(restartDrain.settled).toBe(1);
    expect(writes).toBe(0);

    // Also verify incomingWebhooks.recoverAcceptedDeliveries resets any accepted rows back to pending on copy open.
    const post2 = await handler(
      publicHookRequest(token, {
        headers: { "content-type": "text/plain" },
        body: "Second crash row",
      }),
    );
    const { deliveryId: delivery2Id } = (await post2.json()) as { deliveryId: string };
    storage.incomingWebhooks.claimNextDelivery({
      workspaceId: "ws-1",
      ownerUserId: "owner",
      installId: AUTOMATION_SERVER_INSTALL_ID,
      generation: host.generation,
      leaseId: "1:crashed-again",
      nowMs: 1_760_000_003_000,
    });
    const recovered = storage.incomingWebhooks.recoverAcceptedDeliveries({
      workspaceId: "ws-1",
      installId: AUTOMATION_SERVER_INSTALL_ID,
      nowMs: 1_760_000_004_000,
    });
    expect(recovered).toBe(1);
    const recoveredRow = inspect(storagePath(storage), (db) =>
      db
        .prepare(
          "SELECT state, accepted_lease_id FROM sync_relay_webhook_deliveries WHERE delivery_id = ?",
        )
        .get(delivery2Id),
    ) as { state: string; accepted_lease_id: string | null };
    expect(recoveredRow).toEqual({ state: "pending", accepted_lease_id: null });
  });

  it("requires server-hosted automations and an active server automation host at create, resume, and ingress", async () => {
    // 1. Server without automationServer enabled -> GET 503, POST 503.
    const disabled = await setup({ automationServerEnabled: false });
    const getDisabled = await disabled.handler(request("owner", "/sync/ws-1/webhooks"));
    expect(getDisabled.status).toBe(503);
    // It says there are none, so a share's check knows it pauses none.
    expect(await getDisabled.json()).toMatchObject({ webhooks: [] });
    const createDisabled = await disabled.handler(
      request("owner", "/sync/ws-1/webhooks", {
        ...jsonBody({ name: "No Server", collectionPath: "Incoming" }),
        method: "POST",
      }),
    );
    expect(createDisabled.status).toBe(503);

    // 2. Workspace whose active automation host is a desktop computer -> POST create returns 409.
    const { storage, handler } = await setup({ automationServerEnabled: true });
    storage.checkInAutomationComputer({
      workspaceId: "ws-1",
      ownerUserId: "owner",
      installId: "desktop-computer-1",
      label: "Ice Laptop",
      claim: true,
      server: null,
      nowMs: 1_760_000_000_000,
    });
    const createOnComputer = await handler(
      request("owner", "/sync/ws-1/webhooks", {
        ...jsonBody({ name: "Computer Hosted", collectionPath: "Incoming" }),
        method: "POST",
      }),
    );
    expect(createOnComputer.status).toBe(409);
    expect(await createOnComputer.json()).toMatchObject({
      ok: false,
      error: expect.stringContaining("automation host"),
    });
    expect(countRows(storagePath(storage), "sync_relay_incoming_webhooks")).toBe(0);

    // 2b. Desktop-to-server handover in progress (installId = server, handoverFrom = desktop-computer-1)
    // must also be refused until handover completes (handoverFrom === null)!
    const genBeforeHandover = storage.readAutomationHost({
      workspaceId: "ws-1",
      ownerUserId: "owner",
      server: { label: "dohc server" },
      nowMs: 1_760_000_000_000,
    }).host!.generation;
    storage.chooseAutomationHost({
      workspaceId: "ws-1",
      ownerUserId: "owner",
      installId: AUTOMATION_SERVER_INSTALL_ID,
      generation: genBeforeHandover,
      server: { label: "dohc server" },
      nowMs: 1_760_000_001_000,
    });
    const createDuringHandover = await handler(
      request("owner", "/sync/ws-1/webhooks", {
        ...jsonBody({ name: "Mid-Handover", collectionPath: "Incoming" }),
        method: "POST",
      }),
    );
    expect(createDuringHandover.status).toBe(409);

    // 3. After switching host to server (completed handover), creating works; if host later switches back to computer, ingress refuses with 503 and resume refuses with 409!
    storage.db
      .prepare("DELETE FROM sync_relay_automation_hosts WHERE workspace_id = ?")
      .run("ws-1");
    const created = await handler(
      request("owner", "/sync/ws-1/webhooks", {
        ...jsonBody({ name: "Server Hosted", collectionPath: "Incoming" }),
        method: "POST",
      }),
    );
    expect(created.status).toBe(201);
    const { webhook, token } = (await created.json()) as {
      webhook: { webhookId: string };
      token: string;
    };

    // Pause it, then switch host to computer.
    await handler(
      request("owner", `/sync/ws-1/webhooks/${webhook.webhookId}`, {
        ...jsonBody({ paused: true }),
        method: "PATCH",
      }),
    );
    storage.db
      .prepare("UPDATE sync_relay_automation_hosts SET install_id = ? WHERE workspace_id = ?")
      .run("desktop-computer-1", "ws-1");
    const resumeOnComputer = await handler(
      request("owner", `/sync/ws-1/webhooks/${webhook.webhookId}`, {
        ...jsonBody({ paused: false }),
        method: "PATCH",
      }),
    );
    expect(resumeOnComputer.status).toBe(409);
    expect(await resumeOnComputer.json()).toMatchObject({
      ok: false,
      error: expect.stringContaining("automation host"),
    });

    // Unpause directly in DB to verify public ingress also refuses with 503 when host is a computer.
    storage.db
      .prepare("UPDATE sync_relay_incoming_webhooks SET paused = 0 WHERE webhook_id = ?")
      .run(webhook.webhookId);
    const ingressOnComputer = await handler(
      publicHookRequest(token, {
        headers: { "content-type": "text/plain" },
        body: "must not queue into undrained workspace",
      }),
    );
    expect(ingressOnComputer.status).toBe(503);
    expect(countRows(storagePath(storage), "sync_relay_webhook_deliveries")).toBe(0);

    // Also verify ingress and resume refuse with 503 / 409 during a desktop-to-server handover.
    storage.db
      .prepare(
        "UPDATE sync_relay_automation_hosts SET install_id = ?, handover_from = ? WHERE workspace_id = ?",
      )
      .run(AUTOMATION_SERVER_INSTALL_ID, "desktop-computer-1", "ws-1");
    const ingressDuringHandover = await handler(
      publicHookRequest(token, {
        headers: { "content-type": "text/plain" },
        body: "must not queue during handover",
      }),
    );
    expect(ingressDuringHandover.status).toBe(503);
    storage.db
      .prepare("UPDATE sync_relay_incoming_webhooks SET paused = 1 WHERE webhook_id = ?")
      .run(webhook.webhookId);
    const resumeDuringHandover = await handler(
      request("owner", `/sync/ws-1/webhooks/${webhook.webhookId}`, {
        ...jsonBody({ paused: false }),
        method: "PATCH",
      }),
    );
    expect(resumeDuringHandover.status).toBe(409);
    expect(countRows(storagePath(storage), "sync_relay_webhook_deliveries")).toBe(0);

    // 4. Server automation capacity full -> POST create returns 503 and inserts no webhook.
    const full = await setup({ automationServerEnabled: true });
    for (let i = 0; i < AUTOMATION_SERVER_MAX_WORKSPACES; i += 1) {
      const wsId = `ws-cap-${i}`;
      full.storage.workspaces.claim({ workspaceId: wsId, ownerUserId: "owner", createdAtMs: 1 });
      full.storage.chooseAutomationHost({
        workspaceId: wsId,
        ownerUserId: "owner",
        installId: AUTOMATION_SERVER_INSTALL_ID,
        generation: 0,
        server: { label: "dohc server" },
        nowMs: 1_760_000_000_000,
      });
    }
    const createWhenFull = await full.handler(
      request("owner", "/sync/ws-1/webhooks", {
        ...jsonBody({ name: "Over Capacity", collectionPath: "Incoming" }),
        method: "POST",
      }),
    );
    expect(createWhenFull.status).toBe(503);
    expect(countRows(storagePath(full.storage), "sync_relay_incoming_webhooks")).toBe(0);
  });
});

describe("signed incoming webhooks", () => {
  const STRIPE_SECRET = "whsec_test_5bQ1sJm2vH9kT4pX7cR0yL3nW8aF6dE";
  // Stripe sends pretty-printed JSON and signs these exact bytes.
  const checkoutCompleted = `{
  "id": "evt_1QhJ2kLmN3oP4qR5sT6uV7wX",
  "object": "event",
  "api_version": "2024-06-20",
  "created": 1760000000,
  "data": {
    "object": {
      "id": "cs_test_a1B2c3D4e5F6g7H8",
      "object": "checkout.session",
      "amount_total": 2000,
      "currency": "usd",
      "metadata": { "order": "A-17" },
      "payment_status": "paid",
      "status": "complete"
    }
  },
  "livemode": false,
  "type": "checkout.session.completed"
}`;
  const hmac = (secret: string, text: string) =>
    createHmac("sha256", secret).update(text).digest("hex");
  const stripeHeader = (body: string, seconds: number, secret = STRIPE_SECRET) =>
    `t=${seconds},v1=${hmac(secret, `${seconds}.${body}`)}`;

  async function createSigned(
    handler: Awaited<ReturnType<typeof setup>>["handler"],
    patch: Record<string, unknown>,
  ) {
    const created = await handler(
      request("owner", "/sync/ws-1/webhooks", {
        ...jsonBody({ name: "Payments", collectionPath: "Incoming", ...patch }),
        method: "POST",
      }),
    );
    expect(created.status).toBe(201);
    return (await created.json()) as {
      token: string;
      webhook: { webhookId: string; signing?: unknown; eventTypes?: unknown };
    };
  }

  const deliveries = (storage: StorageContext) =>
    Number(
      storage.db.prepare("SELECT COUNT(*) AS count FROM sync_relay_webhook_deliveries").get()
        ?.count,
    );

  it("queues a Stripe Checkout event only when its signature matches the exact bytes, in time, and listed", async () => {
    const { storage, handler, advanceMs } = await setup();
    const { token, webhook } = await createSigned(handler, {
      signing: { scheme: "stripe", secret: STRIPE_SECRET },
      eventTypes: ["checkout.session.completed"],
    });
    expect(webhook.signing).toEqual({ scheme: "stripe", toleranceSeconds: 300 });
    expect(webhook.eventTypes).toEqual(["checkout.session.completed"]);
    const row = storage.db
      .prepare("SELECT signing_json FROM sync_relay_incoming_webhooks")
      .get() as { signing_json: string };
    expect(row.signing_json).not.toContain(STRIPE_SECRET);

    const now = () => Math.floor(1_760_000_000_000 / 1000);
    const send = (body: string, signature: string | null, extra: Record<string, string> = {}) =>
      handler(
        publicHookRequest(token, {
          headers: {
            "content-type": "application/json; charset=utf-8",
            ...(signature === null ? {} : { "stripe-signature": signature }),
            ...extra,
          },
          body,
        }),
      );

    const refused = [
      await send(checkoutCompleted, null),
      await send(
        checkoutCompleted,
        stripeHeader(checkoutCompleted, now(), "whsec_some_other_secret_00"),
      ),
      await send(checkoutCompleted, stripeHeader(checkoutCompleted, now() - 301)),
      await send(
        JSON.stringify(JSON.parse(checkoutCompleted)),
        stripeHeader(checkoutCompleted, now()),
      ),
      await send(
        checkoutCompleted,
        `t=${now()},t=${now()},v1=${hmac(STRIPE_SECRET, `${now()}.${checkoutCompleted}`)}`,
      ),
    ];
    expect(refused.map((response) => response.status)).toEqual([401, 401, 401, 401, 401]);
    expect(deliveries(storage)).toBe(0);

    // A rotating Stripe endpoint lists one v1 per secret; any match passes.
    const rotated = `${stripeHeader(checkoutCompleted, now(), "whsec_retired_secret_000000")},v1=${hmac(STRIPE_SECRET, `${now()}.${checkoutCompleted}`)}`;
    const accepted = await send(checkoutCompleted, rotated);
    expect(accepted.status).toBe(202);
    const first = (await accepted.json()) as { deliveryId: string };

    // Stripe retries the same event with a new timestamp; its event id queues it once.
    advanceMs(60_000);
    const retry = await send(checkoutCompleted, stripeHeader(checkoutCompleted, now() + 60));
    expect(retry.status).toBe(202);
    expect(await retry.json()).toEqual({
      ok: true,
      deliveryId: first.deliveryId,
      deduplicated: true,
    });

    // Headers Stripe doesn't sign can't split one event into two records.
    for (const key of ["replay-2", " "]) {
      const replay = await send(checkoutCompleted, stripeHeader(checkoutCompleted, now() + 60), {
        "idempotency-key": key,
      });
      expect(await replay.json()).toMatchObject({
        deliveryId: first.deliveryId,
        deduplicated: true,
      });
    }
    // A re-send of the same event with a changed field is still that event, not a conflict.
    const resent = checkoutCompleted.replace(
      '"livemode": false',
      '"livemode": false, "pending_webhooks": 0',
    );
    const again = await send(resent, stripeHeader(resent, now() + 60));
    expect(again.status).toBe(202);
    expect(await again.json()).toEqual({
      ok: true,
      deliveryId: first.deliveryId,
      deduplicated: true,
    });

    const other = checkoutCompleted
      .replace("evt_1QhJ2kLmN3oP4qR5sT6uV7wX", "evt_2other")
      .replace("checkout.session.completed", "customer.created");
    // The signed body's type decides, whatever unsigned headers say.
    const ignored = await send(other, stripeHeader(other, now() + 60), {
      "x-event-type": "checkout.session.completed",
      "x-github-event": "checkout.session.completed",
    });
    expect(ignored.status).toBe(200);
    expect(await ignored.json()).toEqual({ ok: true, ignored: true });
    expect(deliveries(storage)).toBe(1);
    expect(
      Number(storage.db.prepare("SELECT COUNT(*) AS count FROM sync_relay_notices").get()?.count),
    ).toBe(0);
  });

  it("checks GitHub and plain HMAC signatures, and keys GitHub retries by delivery id", async () => {
    const { storage, handler } = await setup();
    const secret = "github-hook-secret-0123456789";
    const github = await createSigned(handler, { signing: { scheme: "github", secret } });
    const body = JSON.stringify({ action: "opened", number: 7 });
    const push = (signature: string, delivery = "72d3162e-cc78-11e3-81ab-4c9367dc0958") =>
      handler(
        publicHookRequest(github.token, {
          headers: {
            "content-type": "application/json",
            "x-github-event": "pull_request",
            "x-github-delivery": delivery,
            "x-hub-signature-256": signature,
          },
          body,
        }),
      );
    expect((await push(hmac(secret, body))).status).toBe(401);
    expect((await push(`sha256=${hmac("wrong-secret-0123456789", body)}`)).status).toBe(401);
    expect((await push(`sha256=${hmac(secret, body)}`)).status).toBe(202);
    expect(await (await push(`sha256=${hmac(secret, body)}`)).json()).toMatchObject({
      deduplicated: true,
    });

    expect(github.webhook.signing).toEqual({ scheme: "github" });
    const plain = await createSigned(handler, { signing: { scheme: "hmac-sha256", secret } });
    const sendPlain = (signature: string) =>
      handler(
        publicHookRequest(plain.token, {
          headers: { "content-type": "text/plain", "x-webhook-signature": signature },
          body: "hello",
        }),
      );
    expect((await sendPlain(hmac(secret, "hello!"))).status).toBe(401);
    expect((await sendPlain(hmac(secret, "hello"))).status).toBe(202);
    expect((await sendPlain(`sha256=${hmac(secret, "hello").toUpperCase()}`)).status).toBe(202);
    expect(deliveries(storage)).toBe(3);

    // An unsigned webhook can still keep only some event types, read from the body's type.
    const notes = await createSigned(handler, { eventTypes: ["note.created"] });
    const sendNote = (type: string) =>
      handler(
        publicHookRequest(notes.token, {
          headers: { "content-type": "application/json", "x-github-event": "note.created" },
          body: JSON.stringify({ type }),
        }),
      );
    expect(await (await sendNote("note.deleted")).json()).toEqual({ ok: true, ignored: true });
    expect((await sendNote("note.created")).status).toBe(202);
    expect(deliveries(storage)).toBe(4);
  });

  it("reseals signing secrets under a new relay key so the old key can be removed", async () => {
    const { storage } = await setup();
    const newKey = "n".repeat(32);
    const rotated = workspaceSecretKeyring({ linkKey: LINK_KEY, secretKeys: `v1:${newKey}` })!;
    const newOnly = workspaceSecretKeyring({ linkKey: null, secretKeys: `v1:${newKey}` })!;
    const handlerWith = (secretKeyring: WorkspaceSecretKeyring) =>
      testHandler(storage, {
        nowMs: () => 1_760_000_000_000,
        relayPublicOrigin: "https://sync.example.com",
        resolvePhoneCapableAccountSession: resolveDesktopOrOtherSession,
        automationServer: { label: "dohc server" },
        secretKeyring,
      });
    const secret = "rotate-secret-0123456789";
    const { token } = await createSigned(
      handlerWith(workspaceSecretKeyring({ linkKey: LINK_KEY })!),
      {
        signing: { scheme: "hmac-sha256", secret },
      },
    );
    const post = (handler: ReturnType<typeof testHandler>, body: string) =>
      handler(
        publicHookRequest(token, {
          headers: { "content-type": "text/plain", "x-webhook-signature": hmac(secret, body) },
          body,
        }),
      );
    expect((await post(handlerWith(newOnly), "before")).status).toBe(503);

    // An owner's change between the read and the write wins, and the reseal counts it.
    const raced = {
      listWorkspaceSecretSeals: () => [],
      replaceWorkspaceSecretSeal: () => false,
      incomingWebhooks: {
        signingSeals: () => storage.incomingWebhooks.signingSeals(),
        replaceSigningSeal: () => false,
      },
    };
    expect(resealWorkspaceSecrets(raced, rotated)).toEqual({
      resealed: 0,
      current: 0,
      unreadable: 0,
      changed: 1,
    });

    expect(resealWorkspaceSecrets(storage, rotated)).toEqual({
      resealed: 1,
      current: 0,
      unreadable: 0,
      changed: 0,
    });
    expect((await post(handlerWith(newOnly), "after")).status).toBe(202);
    expect(resealWorkspaceSecrets(storage, rotated)).toMatchObject({ resealed: 0, current: 1 });

    storage.db
      .prepare(`UPDATE sync_relay_incoming_webhooks SET signing_json = '{"keyId":1}'`)
      .run();
    expect(resealWorkspaceSecrets(storage, rotated)).toMatchObject({ resealed: 0, unreadable: 1 });
  });

  it("answers 503 when a webhook's sealed secret can't be opened, and never opens it for another webhook", async () => {
    const { storage, handler } = await setup();
    const first = await createSigned(handler, {
      signing: { scheme: "hmac-sha256", secret: "first-secret-0123456789" },
    });
    const second = await createSigned(handler, {
      signing: { scheme: "hmac-sha256", secret: "second-secret-012345678" },
    });
    // A seal copied onto another webhook is bound to its own webhook and can't be opened there.
    storage.db
      .prepare(
        `UPDATE sync_relay_incoming_webhooks
            SET signing_json = (SELECT signing_json FROM sync_relay_incoming_webhooks WHERE webhook_id = ?)
          WHERE webhook_id = ?`,
      )
      .run(first.webhook.webhookId, second.webhook.webhookId);
    const copied = await handler(
      publicHookRequest(second.token, {
        headers: {
          "content-type": "text/plain",
          "x-webhook-signature": hmac("first-secret-0123456789", "hi"),
        },
        body: "hi",
      }),
    );
    expect(copied.status).toBe(503);
    expect(deliveries(storage)).toBe(0);
  });
  it("adds the signing columns to a store opened by an older build", async () => {
    const storage = await testStorage();
    const dbPath = storagePath(storage);
    closeTestStorage(storage);
    const db = inspectDatabase(dbPath);
    db.exec("ALTER TABLE sync_relay_incoming_webhooks DROP COLUMN signing_json");
    db.exec("ALTER TABLE sync_relay_incoming_webhooks DROP COLUMN event_types_json");
    db.exec("DELETE FROM sync_relay_migrations WHERE migration_id = 'incoming-webhook-signing-v1'");
    db.close();
    closeTestStorage(reopenTestStorage(dbPath));
    expect(
      inspect(dbPath, (inspected) =>
        inspected
          .prepare(
            "SELECT name FROM pragma_table_info('sync_relay_incoming_webhooks') WHERE name IN ('signing_json', 'event_types_json') ORDER BY name",
          )
          .all(),
      ),
    ).toEqual([{ name: "event_types_json" }, { name: "signing_json" }]);
  });

  it("keeps document webhooks active across unclaimed invites, unrelated folder shares, and hidden member folders, and pauses atomically once a recipient gains reach", async () => {
    const { storage, handler } = await setup();

    // Commit a private Leads collection and an unrelated Notes folder.
    const commitFile = (path: string, text: string, originSeq: number) => {
      const bytes = new TextEncoder().encode(text);
      const sha = createHash("sha256").update(bytes).digest("hex");
      storage.putBlob({ workspaceId: "ws-1", sha256: sha, content: bytes, createdAtMs: 1_000 });
      storage.appendLogBatch({
        workspaceId: "ws-1",
        originId: "owner-origin",
        ops: [
          {
            originSeq,
            opKind: "moment.append",
            payloadJson: JSON.stringify({
              versionId: "main",
              objectId: `obj_${originSeq}`,
              momentId: `mom_${originSeq}`,
              operation: "write",
              path,
              payloadAfterPath: path,
              payloadAfterBlobSha256: sha,
              payloadAfterContentKind: "text",
              payloadAfterByteLength: bytes.byteLength,
              recordedAtMs: 1_000 + originSeq,
            }),
            recordedAtMs: 1_000 + originSeq,
          },
        ],
      });
    };
    commitFile("Leads/collection.yaml", "id: col_leads\nname: Leads\n", 0);
    commitFile("Notes/readme.md", "# Notes\n", 1);

    // Hide Leads from workspace members (`members: null`).
    const hideRule = storage.changeFolderRule({
      workspaceId: "ws-1",
      actorUserId: "owner",
      change: { kind: "create", folder: "Leads", rule: { members: null, people: new Map() } },
      nowMs: 2_000,
    });
    expect(hideRule.ok).toBe(true);

    const created = await handler(
      request("owner", "/sync/ws-1/webhooks", {
        ...jsonBody({ name: "Leads Hook", collectionPath: "Leads" }),
        method: "POST",
      }),
    );
    expect(created.status).toBe(201);
    const { webhook, token } = (await created.json()) as {
      webhook: { webhookId: string };
      token: string;
    };

    // 1. Unrelated folder share (Notes) does not pause Leads webhook.
    await createShare(handler, "owner", "ws-1", {
      recipientUserId: "viewer-notes",
      paths: ["Notes"],
      access: "view",
    });
    expect(
      (
        await handler(
          publicHookRequest(token, {
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ title: "After unrelated share" }),
          }),
        )
      ).status,
    ).toBe(202);

    // 2. Unclaimed workspace member invite does NOT pause Leads webhook.
    const invitedPending = storage.members.invite({
      workspaceId: "ws-1",
      actorUserId: "owner",
      email: "pending@dohc.test",
      recipientUserId: null,
      workspaceName: "Home",
      newShareId: () => "shr_members",
      newMemberId: () => "mem_pending",
      newGrantId: () => "grt_pending",
      nowMs: 3_000,
    });
    expect(invitedPending.ok).toBe(true);
    expect(
      (
        await handler(
          publicHookRequest(token, {
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ title: "After pending member invite" }),
          }),
        )
      ).status,
    ).toBe(202);

    // 3. Active workspace member joins: Leads is hidden by folder rule (`members: null`), so webhook STILL stays active!
    const invitedActive = storage.members.invite({
      workspaceId: "ws-1",
      actorUserId: "owner",
      email: "member@dohc.test",
      recipientUserId: "member-1",
      workspaceName: "Home",
      newShareId: () => "shr_members_unused",
      newMemberId: () => "mem_active",
      newGrantId: () => "grt_active",
      nowMs: 3_100,
    });
    expect(invitedActive.ok).toBe(true);
    expect(
      (
        await handler(
          publicHookRequest(token, {
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ title: "After active member with hidden folder" }),
          }),
        )
      ).status,
    ).toBe(202);

    // 4. Unclaimed direct email share covering Leads does NOT pause until claimed.
    storage.createShare({
      share: {
        shareId: "shr_email_leads",
        workspaceId: "ws-1",
        granterUserId: "owner",
        selectorJson: JSON.stringify({ paths: ["Leads"], versionId: null }),
        createdAtMs: 3_200,
      },
      grant: {
        grantId: "grt_email_leads",
        shareId: "shr_email_leads",
        principalKind: "email",
        principalUserId: null,
        principalEmail: "invitee@dohc.test",
        access: "view",
        generation: 1,
        status: "active",
        createdAtMs: 3_200,
        revokedAtMs: null,
        parentGrantId: null,
      },
    });
    expect(
      (
        await handler(
          publicHookRequest(token, {
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ title: "Before email invite claimed" }),
          }),
        )
      ).status,
    ).toBe(202);

    // 5. Claiming the email share invite immediately pauses the Leads webhook atomically!
    expect(storage.claimPendingSharesForEmail("invitee@dohc.test", "invitee-1")).toBe(1);
    expect(
      (
        await handler(
          publicHookRequest(token, {
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ title: "After email invite claimed" }),
          }),
        )
      ).status,
    ).toBe(404);

    // Revoke the claimed direct share and resume Leads webhook (active member still cannot see Leads!).
    storage.revokeShare("shr_email_leads", 4_000);
    const resumed = await handler(
      request("owner", `/sync/ws-1/webhooks/${webhook.webhookId}`, {
        ...jsonBody({ paused: false }),
        method: "PATCH",
      }),
    );
    expect(resumed.status).toBe(200);

    // 6. Clearing the folder hide rule exposes Leads to member-1 -> atomically pauses Leads webhook!
    if (!hideRule.ok) throw new Error("expected hideRule ok");
    const cleared = storage.changeFolderRule({
      workspaceId: "ws-1",
      actorUserId: "owner",
      change: { kind: "clear", ruleId: hideRule.ruleId, revision: hideRule.revision },
      nowMs: 5_000,
    });
    expect(cleared.ok).toBe(true);
    expect(
      (
        await handler(
          publicHookRequest(token, {
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ title: "After folder rule cleared" }),
          }),
        )
      ).status,
    ).toBe(404);
  });
});

// A share of a canvas leaves every list folder inside it out (ADR 0023), so
// the list's webhooks stay private. Any other reach still pauses them.
describe("incoming webhooks on a list inside a canvas folder", () => {
  const CANVAS = "canvas-11111111-2222-4333-8444-555555555555";
  const LIST = `${CANVAS}/Leads`;
  const LIST_YAML = "id: col_leads\nname: Leads\n";

  // A home with one canvas, before any list.
  async function canvasHome() {
    const { storage, handler } = await setup();
    let originSeq = 0;
    const commit = (path: string, text: string) => {
      const bytes = new TextEncoder().encode(text);
      const sha = createHash("sha256").update(bytes).digest("hex");
      storage.putBlob({ workspaceId: "ws-1", sha256: sha, content: bytes, createdAtMs: 1_000 });
      const seq = originSeq++;
      storage.appendLogBatch({
        workspaceId: "ws-1",
        originId: "owner-origin",
        ops: [
          {
            originSeq: seq,
            opKind: "moment.append",
            payloadJson: JSON.stringify({
              versionId: "main",
              objectId: `obj_${seq}`,
              momentId: `mom_${seq}`,
              operation: "write",
              path,
              payloadAfterPath: path,
              payloadAfterBlobSha256: sha,
              payloadAfterContentKind: "text",
              payloadAfterByteLength: bytes.byteLength,
              recordedAtMs: 1_000 + seq,
            }),
            recordedAtMs: 1_000 + seq,
          },
        ],
      });
      return `obj_${seq}`;
    };
    commit(`${CANVAS}/canvas.dohc.json`, '{"widgets":[]}');
    const createWebhook = async (name: string, collectionPath = LIST) => {
      const created = await handler(
        request("owner", "/sync/ws-1/webhooks", {
          ...jsonBody({ name, collectionPath }),
          method: "POST",
        }),
      );
      expect(created.status, await created.clone().text()).toBe(201);
      return (await created.json()) as { webhook: { webhookId: string }; token: string };
    };
    const paused = () =>
      Object.fromEntries(
        storage.incomingWebhooks.list("ws-1").map((webhook) => [webhook.name, webhook.paused]),
      );
    let grants = 0;
    const grant = (selector: Record<string, unknown>, access: string) => {
      const id = `grant_${grants++}`;
      expect(
        storage.createShare({
          share: {
            shareId: `shr_${id}`,
            workspaceId: "ws-1",
            granterUserId: "owner",
            selectorJson: JSON.stringify(selector),
            createdAtMs: 3_000,
          },
          grant: {
            grantId: id,
            shareId: `shr_${id}`,
            principalKind: "user",
            principalUserId: `recipient-${id}`,
            principalEmail: null,
            access,
            generation: 1,
            status: "active",
            createdAtMs: 3_000,
            revokedAtMs: null,
            parentGrantId: null,
          },
        }),
      ).toBe(true);
    };
    return { storage, handler, commit, createWebhook, paused, grant };
  }

  async function canvasListWebhook() {
    const home = await canvasHome();
    const listObjectId = home.commit(`${LIST}/collection.yaml`, LIST_YAML);
    const created = await home.createWebhook("Leads Hook");
    expect(home.paused()).toEqual({ "Leads Hook": false });
    return { ...home, ...created, listObjectId };
  }

  it("lists the canvas list folders with the webhooks, only for the owner", async () => {
    const { handler, commit } = await canvasListWebhook();
    commit(`${CANVAS}/Old/dataset.json`, "{}");
    await createShare(handler, "owner", "ws-1", {
      recipientUserId: "editor-1",
      paths: [CANVAS],
      access: "edit",
    });
    const listed = await handler(request("owner", "/sync/ws-1/webhooks"));
    expect(listed.status).toBe(200);
    expect(
      ((await listed.json()) as { canvasListFolders: string[] }).canvasListFolders.sort(),
    ).toEqual([`${CANVAS}/Old`, LIST].sort());
    // Someone the canvas is shared with can't read them.
    expect((await handler(request("editor-1", "/sync/ws-1/webhooks"))).status).toBe(404);
  });

  it("leaves the list folders out past their budget rather than send part of them", async () => {
    const { storage, handler } = await canvasListWebhook();
    // The home already has one list folder.
    addListFolders(storage, MAX_LISTED_CANVAS_LIST_FOLDERS - 1);
    const folders = async () =>
      (await (await handler(request("owner", "/sync/ws-1/webhooks"))).json()) as {
        canvasListFolders?: string[];
        webhooks: unknown[];
      };
    const atBudget = await folders();
    expect(atBudget.canvasListFolders).toHaveLength(MAX_LISTED_CANVAS_LIST_FOLDERS);
    storage.db.prepare(CANVAS_LIST_FOLDER_INSERT_SQL).run("ws-1", `${CANVAS}/One more`);
    const past = await folders();
    expect(past).not.toHaveProperty("canvasListFolders");
    expect(past.webhooks).toHaveLength(1);
  });

  // The owner's desktop reads the folders to tell which automation steps a
  // share reaches, so a server without incoming webhooks still gives them.
  it.each([
    ["without server-hosted automations", { automationServerEnabled: false }, { webhooks: [] }],
    ["without a link key", { withoutLinkKey: true }, {}],
  ] as const)(
    "gives the list folders with its 503 %s, only to the owner",
    async (_, options, rest) => {
      const { storage, handler } = await setup(options);
      storage.db.prepare(CANVAS_LIST_FOLDER_INSERT_SQL).run("ws-1", LIST);
      await createShare(handler, "owner", "ws-1", {
        recipientUserId: "editor-1",
        paths: [CANVAS],
        access: "edit",
      });
      const listed = async () => {
        const response = await handler(request("owner", "/sync/ws-1/webhooks"));
        return {
          status: response.status,
          body: (await response.json()) as Record<string, unknown>,
        };
      };
      const first = await listed();
      expect(first).toEqual({
        status: 503,
        body: { ok: false, error: expect.any(String), canvasListFolders: [LIST], ...rest },
      });
      // Someone the canvas is shared with can't read them.
      expect((await handler(request("editor-1", "/sync/ws-1/webhooks"))).status).toBe(404);
      // Past the budget the field is left out.
      addListFolders(storage, MAX_LISTED_CANVAS_LIST_FOLDERS);
      const past = await listed();
      expect(past.status).toBe(503);
      expect(past.body).not.toHaveProperty("canvasListFolders");
      expect(past.body).toMatchObject(rest);
    },
  );

  it("leaves the list folders out of a 503 that answers something else", async () => {
    const { storage, handler } = await setup({ withoutLinkKey: true });
    storage.db.prepare(CANVAS_LIST_FOLDER_INSERT_SQL).run("ws-1", LIST);
    const created = await handler(
      request("owner", "/sync/ws-1/webhooks", {
        method: "POST",
        ...jsonBody({ name: "Leads Hook", collectionPath: LIST }),
      }),
    );
    expect(created.status).toBe(503);
    expect(await created.json()).not.toHaveProperty("canvasListFolders");
  });

  // One transaction, so two thousand rows take milliseconds rather than seconds.
  function addListFolders(storage: Pick<StorageContext, "db">, count: number) {
    const insert = storage.db.prepare(CANVAS_LIST_FOLDER_INSERT_SQL);
    storage.db.exec("BEGIN");
    for (let i = 1; i <= count; i++) insert.run("ws-1", `${CANVAS}/List ${i}`);
    storage.db.exec("COMMIT");
  }

  it("keeps running and delivering when the owner shares the canvas at Edit", async () => {
    const { storage, handler, createWebhook, paused, webhook, token, listObjectId } =
      await canvasListWebhook();
    await createShare(handler, "owner", "ws-1", {
      recipientUserId: "editor-1",
      paths: [CANVAS],
      access: "edit",
    });
    expect(paused()).toEqual({ "Leads Hook": false });
    // A new webhook on the list starts unpaused while the canvas is shared.
    await createWebhook("Second Hook");
    expect(paused()).toEqual({ "Leads Hook": false, "Second Hook": false });

    // An event still reaches the list, and the relay admits the record it writes.
    const post = await handler(
      publicHookRequest(token, {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "After canvas share" }),
      }),
    );
    expect(post.status, await post.clone().text()).toBe(202);
    const host = storage.readAutomationHost({
      workspaceId: "ws-1",
      ownerUserId: "owner",
      server: { label: "dohc server" },
      nowMs: 1_760_000_000_000,
    }).host!;
    const written: Array<{ path: string; text: string }> = [];
    // The replica pushes each record it writes to the relay log, as the automation server does.
    const sync = async () => {
      for (const [originSeq, { path, text }] of written.entries()) {
        const bytes = new TextEncoder().encode(text);
        const sha = createHash("sha256").update(bytes).digest("hex");
        storage.putBlob({ workspaceId: "ws-1", sha256: sha, content: bytes, createdAtMs: 2_000 });
        const pushed = await handler(
          request("owner", "/sync/ws-1/log", {
            ...jsonBody({
              originId: "automation-server-origin",
              ops: [
                {
                  originSeq,
                  opKind: "moment.append",
                  recordedAtMs: 1_760_000_002_000,
                  payload: {
                    versionId: "main",
                    objectId: `obj_record_${originSeq}`,
                    momentId: `mom_record_${originSeq}`,
                    operation: "write",
                    path,
                    payloadAfterPath: path,
                    payloadAfterBlobSha256: sha,
                    payloadAfterContentKind: "text",
                    payloadAfterByteLength: bytes.byteLength,
                    recordedAtMs: 1_760_000_002_000,
                    authors: [
                      {
                        kind: "automation",
                        automationId: `webhook:${webhook.webhookId}`,
                        onBehalfOf: "owner",
                        depth: 0,
                      },
                    ],
                  },
                },
              ],
            }),
            method: "POST",
          }),
        );
        expect(pushed.status, await pushed.clone().text()).toBe(200);
      }
    };
    const drained = await drainIncomingWebhooksForWorkspace({
      storage,
      workspaceId: "ws-1",
      ownerUserId: "owner",
      leaseId: "lease-canvas-list",
      adapter: {
        getActiveVersion: async () => ({ id: "main" }),
        listTextFilePage: async () => ({ files: [] }),
        readTextFile: async ({ path }) =>
          path === `${LIST}/collection.yaml` ? { objectId: listObjectId, text: LIST_YAML } : null,
        writeTextFile: async ({ path, text }) => {
          written.push({ path, text });
          return { objectId: `obj_record_${written.length - 1}` };
        },
        getCollectionRecord: async () => {
          throw new Error("not_found");
        },
      },
      sync,
      isRecordPublished: (path) =>
        storage.currentFileObjectId({ workspaceId: "ws-1", versionId: "main", path }) !== undefined,
      currentGeneration: () => host.generation,
      nowMs: () => 1_760_000_001_000,
      hold: () => () => undefined,
      onWritten: () => undefined,
      onError: (_, error) => {
        throw error;
      },
    });
    expect(written.map((file) => file.path.startsWith(`${LIST}/`))).toEqual([true]);
    expect(drained.settled).toBe(1);
    expect(paused()).toEqual({ "Leads Hook": false, "Second Hook": false });
  });

  it("starts a webhook unpaused on a list created after the canvas was shared", async () => {
    const { handler, commit, createWebhook, paused } = await canvasHome();
    await createShare(handler, "owner", "ws-1", {
      recipientUserId: "editor-1",
      paths: [CANVAS],
      access: "edit",
    });
    commit(`${LIST}/collection.yaml`, LIST_YAML);
    await createWebhook("Leads Hook");
    expect(paused()).toEqual({ "Leads Hook": false });
  });

  it("keeps running when a Group's folder is the canvas, and pauses when it's the list", async () => {
    const room = await canvasListWebhook();
    room.grant(
      { kind: "group", channelWireId: "ch-room", paths: [CANVAS], versionId: null },
      "read-write",
    );
    expect(room.paused()).toEqual({ "Leads Hook": false });

    const list = await canvasListWebhook();
    list.grant(
      { kind: "group", channelWireId: "ch-leads", paths: [LIST], versionId: null },
      "read-write",
    );
    expect(list.paused()).toEqual({ "Leads Hook": true });
  });

  it("pauses when a share of the list folder itself reaches it", async () => {
    for (const paths of [[LIST], [CANVAS, LIST]]) {
      const { handler, paused } = await canvasListWebhook();
      await createShare(handler, "owner", "ws-1", {
        recipientUserId: "viewer-1",
        paths,
        access: "view",
      });
      expect(paused(), paths.join(", ")).toEqual({ "Leads Hook": true });
    }
  });

  it("pauses a list outside the canvas that the same share reaches", async () => {
    const { handler, commit, createWebhook, paused } = await canvasListWebhook();
    commit("Tasks/collection.yaml", "id: col_tasks\nname: Tasks\n");
    await createWebhook("Tasks Hook", "Tasks");
    await createShare(handler, "owner", "ws-1", {
      recipientUserId: "editor-1",
      paths: [CANVAS, "Tasks"],
      access: "edit",
    });
    expect(paused()).toEqual({ "Leads Hook": false, "Tasks Hook": true });
  });

  it("pauses when a whole-version share or a member of the home reaches it, as before", async () => {
    const version = await canvasListWebhook();
    version.grant({ paths: [], versionId: "version-1" }, "view");
    expect(version.paused()).toEqual({ "Leads Hook": true });

    const member = await canvasListWebhook();
    expect(
      member.storage.members.invite({
        workspaceId: "ws-1",
        actorUserId: "owner",
        email: "member@dohc.test",
        recipientUserId: "member-1",
        workspaceName: "Home",
        newShareId: () => "shr_members",
        newMemberId: () => "mem_active",
        newGrantId: () => "grt_active",
        nowMs: 3_000,
      }).ok,
    ).toBe(true);
    expect(member.paused()).toEqual({ "Leads Hook": true });
  });
});
