import {
  BROWSER_ACCOUNT_DEVICE_REMOVE_ROUTE as REMOVE,
  BROWSER_ACCOUNT_DEVICES_ROUTE as LIST,
  parseBrowserAccountDevices,
} from "@dohc/security-contract/account-devices";
import { TokenBucketLimiter } from "@dohc/service-http";
import {
  UnauthorizedError,
  type AccountSessions,
  type AccountSessionSummary,
} from "@dohc/workspace-auth/session";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fenceAccount, initializeAccountDeletion } from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import {
  RELAY_EXCHANGE_KEY,
  SHARE_WEB_ORIGIN,
  closeTestStorages,
  denialBytes,
  testHandler,
  testStorage,
} from "./testing";

afterEach(closeTestStorages);

type Kind = "phone" | "desktop" | "browser";
type Row = AccountSessionSummary & { userId: string; token: string; clientKind: Kind };
const row = (userId: string, clientKind: Kind, createdAtMs: number) =>
  ({
    userId,
    sessionId: `${userId}-${clientKind}`,
    token: `token-${userId}-${clientKind}`,
    createdAtMs,
    userAgent: `agent of ${userId}'s ${clientKind}`,
    clientKind,
  }) satisfies Row;

// Better Auth's session table as the relay sees it: a cookie or a Bearer signs in while its row exists.
async function relay(limiter?: TokenBucketLimiter) {
  const rows: Row[] = [
    row("ana", "browser", 3_000),
    row("ana", "phone", 2_000),
    row("ana", "desktop", 1_000),
    row("ben", "browser", 1_500),
  ];
  const accountSessions: AccountSessions = {
    list: async (userId) => rows.filter((stored) => stored.userId === userId),
    revoke: async ({ userId, callerSessionId, sessionId }) => {
      const mine = (id: string) =>
        rows.findIndex((stored) => stored.sessionId === id && stored.userId === userId);
      if (mine(sessionId) < 0 || mine(callerSessionId) < 0) return null;
      rows.splice(mine(sessionId), 1);
      return Number.MAX_SAFE_INTEGER;
    },
    phoneSessionIsCurrent: async () => true,
    read: async () => new Map(),
  };
  const storage = (await testStorage()) as StorageContext;
  const sockets = { stopSession: vi.fn(), stopPhoneWorkspace: vi.fn() };
  const h = testHandler(storage, {
    relayExchangeKey: RELAY_EXCHANGE_KEY,
    accountSessions,
    resolvePhoneCapableAccountSession: async (request) => {
      const token =
        /^session=(.+)$/u.exec(request.headers.get("cookie") ?? "")?.[1] ??
        /^Bearer (.+)$/u.exec(request.headers.get("authorization") ?? "")?.[1];
      const found = rows.find((stored) => stored.token === token);
      if (!found) throw new UnauthorizedError();
      const { userId, sessionId, clientKind } = found;
      return { userId, sessionId, clientKind, expiresAtMs: Number.MAX_SAFE_INTEGER };
    },
    ownerLiveSockets: () => sockets,
    ...(limiter ? { accountOperationRateLimiter: limiter, nowMs: () => 1_000_000 } : {}),
  });
  return { rows, storage, sockets, h };
}

/** As share-web forwards it. A null header is left out. */
function ask(
  path: string,
  body: unknown,
  token = "token-ana-browser",
  overrides: Record<string, string | null> = {},
  method = "POST",
) {
  const headers = new Headers();
  for (const [name, value] of Object.entries({
    cookie: `session=${token}`,
    origin: SHARE_WEB_ORIGIN,
    "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
    "content-type": "application/json",
    ...overrides,
  }))
    if (value !== null) headers.set(name, value);
  return new Request(`http://relay.test${path}`, {
    method,
    headers,
    ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
  });
}

describe("a browser's list of its account's devices", () => {
  it("lists only its own account's, names the account, marks itself, and carries no token", async () => {
    const { h } = await relay();
    const response = await h(ask(LIST, {}));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({
      ok: true,
      accountId: "ana",
      sessions: (["browser", "phone", "desktop"] as const).map((kind, index) => ({
        sessionId: `ana-${kind}`,
        createdAtMs: 3_000 - index * 1_000,
        client: `agent of ana's ${kind}`,
        kind,
        current: kind === "browser",
      })),
    });
    expect(parseBrowserAccountDevices(JSON.parse(text))).toEqual(JSON.parse(text));
    expect(text).not.toContain("token-");
  });

  it("removes a lost phone, whose next request is refused", async () => {
    const { h, sockets } = await relay();
    const phone = () =>
      h(
        new Request("http://relay.test/sync/account/sessions", {
          headers: { authorization: "Bearer token-ana-phone" },
        }),
      );
    expect((await phone()).status).toBe(200);
    const removed = await h(ask(REMOVE, { sessionId: "ana-phone" }));
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ ok: true, accountId: "ana", sessionId: "ana-phone" });
    expect(sockets.stopSession).toHaveBeenCalledWith("ana", "ana-phone");
    expect((await phone()).status).toBe(401);
  });

  it("answers another account's device exactly as a missing one, and leaves it signed in", async () => {
    const { h, rows } = await relay();
    const missing = await denialBytes(await h(ask(REMOVE, { sessionId: "nobody" })));
    expect(await denialBytes(await h(ask(REMOVE, { sessionId: "ben-browser" })))).toBe(missing);
    expect(rows.map((stored) => stored.sessionId)).toContain("ben-browser");
    const ben = (await (await h(ask(LIST, {}, "token-ben-browser"))).json()) as {
      accountId: string;
      sessions: { sessionId: string }[];
    };
    expect(ben.accountId).toBe("ben");
    expect(ben.sessions.map((session) => session.sessionId)).toEqual(["ben-browser"]);
  });

  const refused: [string, Parameters<typeof ask>[2], Parameters<typeof ask>[3]][] = [
    ["a phone's session in the cookie", "token-ana-phone", {}],
    ["a computer's session in the cookie", "token-ana-desktop", {}],
    ["a phone's Bearer", undefined, { cookie: null, authorization: "Bearer token-ana-phone" }],
    ["a computer's Bearer", undefined, { cookie: null, authorization: "Bearer token-ana-desktop" }],
    [
      "a browser's token as a Bearer",
      undefined,
      { cookie: null, authorization: "Bearer token-ana-browser" },
    ],
    ["an agent's key", undefined, { cookie: null, authorization: "Bearer dohc_agent_key" }],
    ["an agent's key beside the cookie", undefined, { authorization: "Bearer dohc_agent_key" }],
    ["a share link", undefined, { cookie: null, authorization: "LinkCapability link-capability" }],
    [
      "a share link beside the cookie",
      undefined,
      { authorization: "LinkCapability link-capability" },
    ],
    ["an owner page's scheme beside the cookie", undefined, { authorization: "DohcOwner home" }],
    ["nobody", undefined, { cookie: null }],
    ["another site's page", undefined, { origin: "https://elsewhere.test" }],
    ["no origin", undefined, { origin: null }],
    ["a caller without the exchange key", undefined, { "x-dohc-relay-exchange-key": null }],
    [
      "a wrong exchange key",
      undefined,
      { "x-dohc-relay-exchange-key": "wrong-key-wrong-key-wrong-key-wrong" },
    ],
    ["a form", undefined, { "content-type": "application/x-www-form-urlencoded" }],
  ];
  it.each(refused)("refuses %s, and removes nothing", async (_name, token, headers) => {
    const { h, rows } = await relay();
    const before = rows.length;
    for (const [path, body] of [
      [LIST, {}],
      [REMOVE, { sessionId: "ana-desktop" }],
    ] as const) {
      const response = await h(ask(path, body, token, headers));
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain("ana-");
    }
    expect(rows).toHaveLength(before);
  });

  it("refuses a read by address, a query, and any other body", async () => {
    const { h, rows } = await relay();
    for (const request of [
      ask(LIST, {}, undefined, {}, "GET"),
      ask(`${LIST}?accountId=ben`, {}),
      ask(LIST, { accountId: "ben" }),
      ask(LIST, { "": "ben" }),
      ask(REMOVE, {}),
      ask(REMOVE, { sessionId: "ana-phone", accountId: "ben" }),
      ask(REMOVE, { sessionId: "ana phone" }),
      ask(REMOVE, { sessionId: "a".repeat(2_000) }),
      ask(REMOVE, [{ sessionId: "ana-phone" }]),
    ])
      expect((await h(request)).status).toBe(404);
    expect(rows).toHaveLength(4);
  });

  it("answers an ended sign-in with 401, so the page asks for a new one", async () => {
    const { h } = await relay();
    expect((await h(ask(REMOVE, { sessionId: "ana-browser" }))).status).toBe(200);
    expect((await h(ask(LIST, {}))).status).toBe(401);
    expect((await h(ask(REMOVE, { sessionId: "ana-phone" }))).status).toBe(401);
  });

  it("refuses an account being deleted", async () => {
    const { h, storage, rows } = await relay();
    initializeAccountDeletion(storage, "test-key");
    fenceAccount(storage, "test-key", "ana", "ana@dohc.test");
    expect((await h(ask(LIST, {}))).status).toBe(404);
    expect((await h(ask(REMOVE, { sessionId: "ana-phone" }))).status).toBe(404);
    expect(rows).toHaveLength(4);
  });

  it("counts its requests apart from the browser's others", async () => {
    const limiter = new TokenBucketLimiter(1, 1, 16);
    const { h } = await relay(limiter);
    limiter.allow("ana-browser", 1_000_000);
    expect((await h(ask(LIST, {}))).status).toBe(200);
    const busy = await h(ask(LIST, {}));
    expect(busy.status).toBe(503);
    expect(busy.headers.get("retry-after")).toBe("2");
  });
});
