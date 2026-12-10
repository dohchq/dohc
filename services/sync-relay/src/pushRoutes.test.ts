import { createHash, generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceAuth } from "@dohc/workspace-auth/betterAuth";
import {
  createAccountSessionResolver,
  UnauthorizedError,
  type AccountSession,
  type ResolveAccountSession,
  type SessionKind,
} from "@dohc/workspace-auth/session";
import { isPushStatus } from "@dohc/workspace-contracts/push-subscriptions";
import { parsePushVapidPublicKey } from "./pushRoutes";
import {
  fenceAccount,
  initializeAccountDeletion,
  purgeAccountRows,
} from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import type { SyncRelayStorage } from "./storage";
import {
  closeTestStorage,
  closeTestStorages,
  inspect,
  RELAY_EXCHANGE_KEY,
  reopenTestStorage,
  SHARE_WEB_ORIGIN,
  storagePath,
  testHandler,
  testStorage,
} from "./testing";

const limits = {
  maxSessions: 8,
  retentionMs: 60_000,
  maxPendingRequests: 8,
  maxRequestBytes: 100_000,
  maxResponseBytes: 200_000,
  timeoutMs: 1000,
};

function p256Point(): string {
  const jwk = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({
    format: "jwk",
  });
  return Buffer.concat([
    Buffer.from([4]),
    Buffer.from(jwk.x!, "base64url"),
    Buffer.from(jwk.y!, "base64url"),
  ]).toString("base64url");
}
const VAPID = p256Point();
const VAPID_KEY_ID = parsePushVapidPublicKey(VAPID).keyId;
const installation = (n: number) => `installation-${String(n).padStart(9, "0")}`;
const endpoint = (name: string) => `https://push.example.test/send/${name}`;
const fingerprint = (value: string) => createHash("sha256").update(value).digest("hex");
const browserKeys = { p256dh: p256Point(), auth: Buffer.alloc(16, 7).toString("base64url") };

function sessions() {
  const valid = new Map<string, AccountSession>();
  const resolve = vi.fn<ResolveAccountSession>(async (request) => {
    expect([...request.headers.keys()]).toEqual(["cookie"]);
    const token = /^session=([\w-]+)$/u.exec(request.headers.get("cookie") ?? "")?.[1];
    const session = token === undefined ? undefined : valid.get(token);
    if (!session) throw new UnauthorizedError();
    return session;
  });
  return {
    valid,
    resolve,
    signIn(token: string, userId: string, expiresAtMs = 1_000_000, displayName = "Alice") {
      valid.set(token, {
        userId,
        sessionId: `sign-in-${token}`,
        expiresAtMs,
        clientKind: "browser",
        displayName,
      });
    },
  };
}

async function fixture(
  options: {
    vapid?: string | null;
    storage?: SyncRelayStorage;
    hosts?: ReadonlySet<string>;
    resolve?: ResolveAccountSession;
  } = {},
) {
  const storage = options.storage ?? (await testStorage());
  const auth = sessions();
  let clock = 2_000;
  const handler = testHandler(storage, {
    namedBrowserSessionLimits: limits,
    relayExchangeKey: RELAY_EXCHANGE_KEY,
    resolveAccountSession: options.resolve ?? auth.resolve,
    nowMs: () => clock,
    pushHosts: options.hosts ?? new Set(["push.example.test"]),
    ...(options.vapid === null ? {} : { pushVapidPublicKey: options.vapid ?? VAPID }),
  });
  const call = (
    path: string,
    token: string | null,
    init: RequestInit & { headers?: Record<string, string> } = {},
  ) =>
    handler(
      new Request(`http://relay.test/sync/push/${path}`, {
        ...init,
        headers: {
          origin: SHARE_WEB_ORIGIN,
          "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
          ...(token === null ? {} : { cookie: `session=${token}` }),
          ...init.headers,
        },
      }),
    );
  const post = (
    path: string,
    token: string | null,
    body: unknown,
    headers: Record<string, string> = {},
  ) =>
    call(path, token, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json", ...headers },
    });
  const status = (token: string | null, id = installation(1)) =>
    post("status", token, { installationId: id });
  const subscribe = (token: string | null, changes: Record<string, unknown> = {}) =>
    post("subscribe", token, {
      installationId: installation(1),
      vapidKeyId: VAPID_KEY_ID,
      endpoint: endpoint("one"),
      ...browserKeys,
      expiresAtMs: null,
      ...changes,
    });
  const unsubscribe = (token: string | null, id = installation(1)) =>
    post("unsubscribe", token, { installationId: id });
  return {
    storage,
    auth,
    handler,
    call,
    post,
    status,
    subscribe,
    unsubscribe,
    setClock(value: number) {
      clock = value;
    },
  };
}

async function body(response: Response) {
  return (await response.json()) as Record<string, unknown>;
}
const rows = (storage: SyncRelayStorage) =>
  inspect(storagePath(storage), (db) =>
    db
      .prepare(
        "SELECT installation_id, account_user_id, session_id, endpoint, generation FROM sync_relay_push_subscriptions ORDER BY installation_id",
      )
      .all(),
  );

afterEach(async () => {
  await closeTestStorages();
});

describe("push subscriptions", () => {
  it("binds a subscription to the caller's sign-in and keeps it across a restart", async () => {
    const f = await fixture();
    f.auth.signIn("alice-1", "alice");
    const off = await body(await f.status("alice-1"));
    expect(off).toEqual({
      ok: true,
      available: true,
      vapidPublicKey: VAPID,
      vapidKeyId: VAPID_KEY_ID,
      enabled: false,
      generation: null,
      fingerprint: null,
    });
    const on = await f.subscribe("alice-1");
    expect(on.status).toBe(200);
    expect(on.headers.get("cache-control")).toBe("private, no-store");
    const enabled = await body(on);
    expect(isPushStatus(enabled)).toBe(true);
    expect(enabled).toMatchObject({
      enabled: true,
      generation: 1,
      fingerprint: fingerprint(endpoint("one")),
    });
    expect(JSON.stringify(enabled)).not.toContain("push.example.test");

    const dbPath = storagePath(f.storage);
    closeTestStorage(f.storage);
    expect(
      inspect(dbPath, (db) =>
        db
          .prepare(
            "SELECT 1 AS marked FROM sync_relay_migrations WHERE migration_id = 'push-subscriptions-v1'",
          )
          .get(),
      ),
    ).toEqual({ marked: 1 });
    const reopened = await fixture({ storage: reopenTestStorage(dbPath) });
    reopened.auth.signIn("alice-1", "alice");
    expect(await body(await reopened.status("alice-1"))).toEqual(enabled);
  });

  it("takes identity only from the validated session, never from request fields or headers", async () => {
    const f = await fixture();
    f.auth.signIn("alice-1", "alice");
    expect((await f.subscribe("alice-1", { userId: "bob" })).status).toBe(400);
    expect((await f.subscribe("alice-1", { sessionId: "sign-in-bob" })).status).toBe(400);
    expect(
      (await f.post("status", "alice-1", { installationId: installation(1), userId: "bob" }))
        .status,
    ).toBe(400);
    expect((await f.subscribe(null)).status).toBe(401);
    expect(
      (
        await f.post(
          "subscribe",
          null,
          {
            installationId: installation(1),
            vapidKeyId: VAPID_KEY_ID,
            endpoint: endpoint("one"),
            ...browserKeys,
            expiresAtMs: null,
          },
          { authorization: "Bearer test:alice", "x-user-id": "alice" },
        )
      ).status,
    ).toBe(401);
    expect(rows(f.storage)).toEqual([]);
    await f.subscribe("alice-1");
    expect(rows(f.storage)).toEqual([
      {
        installation_id: installation(1),
        account_user_id: "alice",
        session_id: "sign-in-alice-1",
        endpoint: endpoint("one"),
        generation: 1,
      },
    ]);
  });

  it("refuses requests that did not come through share-web, before authenticating", async () => {
    const f = await fixture();
    f.auth.signIn("alice-1", "alice");
    await f.subscribe("alice-1");
    f.auth.resolve.mockClear();
    expect(
      (
        await f.post(
          "subscribe",
          "alice-1",
          {
            installationId: installation(1),
            vapidKeyId: VAPID_KEY_ID,
            endpoint: endpoint("evil"),
            ...browserKeys,
            expiresAtMs: null,
          },
          { origin: "https://evil.example" },
        )
      ).status,
    ).toBe(404);
    const forged: Record<string, string>[] = [
      { origin: "https://evil.example" },
      { "x-dohc-relay-exchange-key": "forged-exchange-key-at-least-32-chars" },
    ];
    for (const headers of forged) {
      expect(
        (await f.post("unsubscribe", "alice-1", { installationId: installation(1) }, headers))
          .status,
      ).toBe(404);
      expect(
        (await f.post("status", "alice-1", { installationId: installation(1) }, headers)).status,
      ).toBe(404);
    }
    expect((await f.call("subscribe", "alice-1")).status).toBe(404);
    expect((await f.call(`status?installationId=${installation(1)}`, "alice-1")).status).toBe(404);
    expect(
      (
        await f.post(
          "unsubscribe",
          "alice-1",
          { installationId: installation(1) },
          { "content-type": "text/plain" },
        )
      ).status,
    ).toBe(400);
    expect(f.auth.resolve).not.toHaveBeenCalled();
    expect(rows(f.storage)).toHaveLength(1);
  });

  it("refuses a phone's session sent as a cookie", async () => {
    const kinds = new Map<string, SessionKind>([
      ["phone-1", "phone"],
      ["browser-1", "browser"],
    ]);
    // Better Auth answers for the cookie; the relay's default account resolver judges its kind.
    const auth = {
      api: {
        getSession: async ({ headers }: { headers: Headers }) => {
          const token = /^session=([\w-]+)$/u.exec(headers.get("cookie") ?? "")?.[1];
          const clientKind = token === undefined ? undefined : kinds.get(token);
          return clientKind
            ? {
                user: { id: "alice" },
                session: {
                  id: `sign-in-${token}`,
                  userId: "alice",
                  expiresAt: 1_000_000,
                  clientKind,
                },
              }
            : null;
        },
      },
    } as unknown as WorkspaceAuth;
    const f = await fixture({ resolve: createAccountSessionResolver(auth) });
    expect((await f.status("phone-1")).status).toBe(401);
    expect((await f.subscribe("phone-1")).status).toBe(401);
    expect(rows(f.storage)).toEqual([]);
    expect(await body(await f.status("browser-1"))).toMatchObject({ enabled: false });
  });

  it("refuses a link holder, who has no account session", async () => {
    const f = await fixture();
    const linkHolders: Record<string, string>[] = [
      { authorization: "LinkCapability " + "a".repeat(43) },
      { cookie: "dohc_link=secret" },
    ];
    for (const headers of linkHolders) {
      const response = await f.post(
        "subscribe",
        null,
        {
          installationId: installation(1),
          vapidKeyId: VAPID_KEY_ID,
          endpoint: endpoint("one"),
          ...browserKeys,
          expiresAtMs: null,
        },
        headers,
      );
      expect(response.status).toBe(401);
      expect(
        (await f.post("status", null, { installationId: installation(1) }, headers)).status,
      ).toBe(401);
    }
    expect(rows(f.storage)).toEqual([]);
  });

  it("never lets one installation or account take another's endpoint or binding", async () => {
    const f = await fixture();
    f.auth.signIn("alice-1", "alice");
    f.auth.signIn("bob-1", "bob");
    await f.subscribe("alice-1");
    const before = rows(f.storage);
    expect((await f.subscribe("bob-1", { installationId: installation(2) })).status).toBe(409);
    expect((await f.subscribe("alice-1", { installationId: installation(2) })).status).toBe(409);
    expect((await f.subscribe("bob-1", { endpoint: endpoint("bob") })).status).toBe(409);
    expect(rows(f.storage)).toEqual(before);
    // Bob learns nothing about Alice's installation, and cannot end it.
    expect(await body(await f.status("bob-1"))).toMatchObject({
      enabled: false,
      generation: null,
      fingerprint: null,
    });
    expect((await f.unsubscribe("bob-1")).status).toBe(200);
    expect(rows(f.storage)).toEqual(before);
    await f.unsubscribe("alice-1");
    expect(
      await body(await f.subscribe("bob-1", { installationId: installation(2) })),
    ).toMatchObject({ enabled: true, generation: 2 });
  });

  it("ends with the sign-in: another sign-in sees alerts off and must bind again", async () => {
    const f = await fixture();
    f.auth.signIn("alice-1", "alice");
    await f.subscribe("alice-1");
    // Signing out ends the session; Better Auth stops validating its cookie.
    f.auth.valid.delete("alice-1");
    expect((await f.status("alice-1")).status).toBe(401);
    expect((await f.unsubscribe("alice-1")).status).toBe(401);
    // The row stays, still naming the ended sign-in, so a sender checking that sign-in skips it.
    expect(rows(f.storage)).toEqual([
      {
        installation_id: installation(1),
        account_user_id: "alice",
        session_id: "sign-in-alice-1",
        endpoint: endpoint("one"),
        generation: 1,
      },
    ]);
    f.auth.signIn("alice-2", "alice");
    expect(await body(await f.status("alice-2"))).toMatchObject({
      enabled: false,
      generation: null,
      fingerprint: null,
    });
    expect(await body(await f.subscribe("alice-2"))).toMatchObject({
      enabled: true,
      generation: 2,
    });
    expect(rows(f.storage)).toEqual([
      expect.objectContaining({ session_id: "sign-in-alice-2", generation: 2 }),
    ]);
    f.auth.signIn("bob-1", "bob");
    expect(await body(await f.status("bob-1"))).toMatchObject({
      enabled: false,
      fingerprint: null,
    });
  });

  it("ends an account's subscriptions when the account is deleted", async () => {
    const f = await fixture();
    f.auth.signIn("alice-1", "alice");
    f.auth.signIn("bob-1", "bob");
    await f.subscribe("alice-1");
    await f.subscribe("bob-1", { installationId: installation(2), endpoint: endpoint("bob") });
    const context = f.storage as unknown as StorageContext;
    initializeAccountDeletion(context, "account-deletion-key-at-least-32-bytes");
    fenceAccount(context, "account-deletion-key-at-least-32-bytes", "alice", "alice@dohc.test");
    expect(rows(f.storage)).toEqual([expect.objectContaining({ account_user_id: "bob" })]);
    expect((await f.status("alice-1")).status).toBe(404);
    expect(
      (
        await f.subscribe("alice-1", {
          installationId: installation(3),
          endpoint: endpoint("three"),
        })
      ).status,
    ).toBe(404);
    // A bind that passed the route's check before the fence still cannot land.
    expect(() =>
      f.storage.bindPushSubscription({
        installationId: installation(3),
        userId: "alice",
        sessionId: "sign-in-alice-1",
        sessionExpiresAtMs: 1_000_000,
        endpoint: endpoint("three"),
        ...browserKeys,
        vapidKeyId: VAPID_KEY_ID,
        browserExpiresAtMs: null,
        nowMs: 2_000,
      }),
    ).toThrow(expect.objectContaining({ code: "not_found" }));
    expect(rows(f.storage)).toEqual([expect.objectContaining({ account_user_id: "bob" })]);
    purgeAccountRows(context, "bob", "bob@dohc.test", {
      workspaces: [],
      shareIds: [],
      datasets: [],
      grantIds: [],
      publicationIds: [],
    });
    expect(rows(f.storage)).toEqual([]);
  });
});
