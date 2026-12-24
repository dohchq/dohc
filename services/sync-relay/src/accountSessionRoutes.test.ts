import { TokenBucketLimiter } from "@dohc/service-http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  UnauthorizedError,
  type AccountSessions,
  type AccountSessionSummary,
  type ResolveAccountSession,
} from "@dohc/workspace-auth/session";
import { createAccountDeletionRoute } from "./accountDeletionRoute";
import { createAccountSessionRoutes } from "./accountSessionRoutes";
import { DiscussionActivityHub } from "./discussionActivity";
import type { StorageContext } from "./storage/context";
import {
  closeTestStorages,
  denialBytes,
  json,
  testHandler,
  testStorage,
  type HandlerOverrides,
} from "./testing";

afterEach(closeTestStorages);

interface StoredSession extends AccountSessionSummary {
  userId: string;
  token: string;
}

// Better Auth's session table as these routes see it: a Bearer token signs in
// while its row exists, and the rows the store lists still carry their tokens.
function sessionTable(rows: StoredSession[]): HandlerOverrides {
  const resolveAccountSession: ResolveAccountSession = async (request) => {
    const row = rows.find(
      (stored) => `Bearer ${stored.token}` === request.headers.get("authorization"),
    );
    if (!row) throw new UnauthorizedError();
    return {
      userId: row.userId,
      sessionId: row.sessionId,
      expiresAtMs: Number.MAX_SAFE_INTEGER,
      clientKind: "desktop",
    };
  };
  const accountSessions: AccountSessions = {
    list: async (userId) => rows.filter((row) => row.userId === userId),
    revoke: async ({ userId, callerSessionId, sessionId }) => {
      const index = rows.findIndex((row) => row.sessionId === sessionId && row.userId === userId);
      if (
        index < 0 ||
        !rows.some((row) => row.sessionId === callerSessionId && row.userId === userId)
      )
        return null;
      rows.splice(index, 1);
      return Number.MAX_SAFE_INTEGER;
    },
    phoneSessionIsCurrent: async ({ userId, sessionId }) =>
      rows.some((row) => row.userId === userId && row.sessionId === sessionId),
    read: async () => new Map(),
  };
  return {
    resolveAccountSession,
    resolvePhoneCapableAccountSession: resolveAccountSession,
    accountSessions,
  };
}

async function relay(
  revokeSession?: AccountSessions["revoke"],
  accountOperationRateLimiter?: TokenBucketLimiter,
) {
  const rows: StoredSession[] = [
    {
      userId: "ana",
      sessionId: "ana-phone",
      token: "token-ana-phone",
      createdAtMs: 2_000,
      userAgent: "dohc-mobile/1 (iPhone)",
      clientKind: "phone",
    },
    {
      userId: "ana",
      sessionId: "ana-desktop",
      token: "token-ana-desktop",
      createdAtMs: 1_000,
      userAgent: null,
      clientKind: "desktop",
    },
    {
      userId: "ben",
      sessionId: "ben-phone",
      token: "token-ben-phone",
      createdAtMs: 1_500,
      userAgent: "dohc-mobile/1 (Android)",
      clientKind: "phone",
    },
  ];
  const storage = (await testStorage()) as StorageContext;
  const activity = new DiscussionActivityHub();
  const sockets = { stopSession: vi.fn(), stopPhoneWorkspace: vi.fn() };
  const table = sessionTable(rows);
  if (revokeSession) table.accountSessions = { ...table.accountSessions!, revoke: revokeSession };
  const h = testHandler(storage, {
    discussionActivity: activity,
    ...table,
    ownerLiveSockets: () => sockets,
    ...(accountOperationRateLimiter ? { accountOperationRateLimiter, nowMs: () => 1_000_000 } : {}),
  });
  return { rows, storage, activity, h, sockets };
}

const as = (token: string, init: RequestInit = {}) => {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  return { ...init, headers };
};
const list = (init: RequestInit) => new Request("http://relay.test/sync/account/sessions", init);
const revoke = (sessionId: string, init: RequestInit) =>
  new Request(`http://relay.test/sync/account/sessions/${encodeURIComponent(sessionId)}/revoke`, {
    ...init,
    method: "POST",
  });

describe("the account's sessions", () => {
  it("lists only the account's sessions, marks the calling one, and carries no token", async () => {
    const { h } = await relay();
    const response = await h(list(as("token-ana-phone")));
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({
      ok: true,
      sessions: [
        {
          sessionId: "ana-phone",
          createdAtMs: 2_000,
          client: "dohc-mobile/1 (iPhone)",
          kind: "phone",
          current: true,
        },
        {
          sessionId: "ana-desktop",
          createdAtMs: 1_000,
          client: null,
          kind: "desktop",
          current: false,
        },
      ],
    });
    expect(text).not.toContain("token");
  });

  it("refuses a request without a Bearer session, one with a cookie, and a fenced account", async () => {
    const { rows, storage, h } = await relay();
    const missing = await denialBytes(await h(list({})));
    expect(await denialBytes(await h(list({ headers: { cookie: "session=ana" } })))).toBe(missing);
    expect(
      await denialBytes(
        await h(list(as("token-ana-phone", { headers: { cookie: "session=ana" } }))),
      ),
    ).toBe(missing);
    expect(
      await denialBytes(
        await h(
          revoke("ana-desktop", as("token-ana-phone", { headers: { cookie: "session=ana" } })),
        ),
      ),
    ).toBe(missing);
    expect((await h(list(as("token-nobody")))).status, "a sign-in it cannot validate").toBe(401);
    createAccountDeletionRoute({
      storage,
      key: "bearer-test",
      fenceKey: "fence-test",
      invalidate() {},
      deleteRuntime: async () => {},
    }).fence("ana", "ana@example.test");
    expect(await denialBytes(await h(list(as("token-ana-phone"))))).toBe(missing);
    expect(await denialBytes(await h(revoke("ana-desktop", as("token-ana-phone"))))).toBe(missing);
    expect(rows.map((row) => row.sessionId)).toContain("ana-desktop");
  });
});

describe("asking too often", () => {
  it("slows one sign-in's list and removals without spending its other requests' allowance", async () => {
    const limiter = new TokenBucketLimiter(2, 1, 16);
    const { rows, h } = await relay(undefined, limiter);
    // The same sign-in's ordinary requests are already at their limit.
    while (limiter.allow("ana-phone", 1_000_000));
    expect((await h(list(as("token-ana-phone")))).status).toBe(200);
    expect((await h(list(as("token-ana-phone")))).status).toBe(200);
    expect((await h(revoke("ana-desktop", as("token-ana-phone")))).status).toBe(503);
    expect(rows.map((row) => row.sessionId)).toContain("ana-desktop");
    expect((await h(list(as("token-ana-desktop")))).status, "another sign-in").toBe(200);
  });
});

describe("revoking a session", () => {
  it("signs out another of the account's own sessions", async () => {
    const { h } = await relay();
    const response = await h(revoke("ana-desktop", as("token-ana-phone")));
    expect(response.status).toBe(200);
    expect(await json(response)).toEqual({ ok: true, sessionId: "ana-desktop" });
    expect((await h(list(as("token-ana-desktop")))).status).toBe(401);
    expect((await json(await h(list(as("token-ana-phone"))))).sessions).toEqual([
      {
        sessionId: "ana-phone",
        createdAtMs: 2_000,
        client: "dohc-mobile/1 (iPhone)",
        kind: "phone",
        current: true,
      },
    ]);
  });

  it("signs out the calling session and ends its live connections", async () => {
    const { h, sockets } = await relay();
    expect((await h(revoke("ana-phone", as("token-ana-phone")))).status).toBe(200);
    expect(sockets.stopSession).toHaveBeenCalledExactlyOnceWith("ana", "ana-phone");
    expect((await h(list(as("token-ana-phone")))).status).toBe(401);
    expect((await h(list(as("token-ana-desktop")))).status).toBe(200);
  });

  it("ends the session's live connections even when the account store can't confirm the change", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const unconfirmed = async () => {
      throw new Error("unconfirmed");
    };
    const { h, sockets, storage } = await relay(unconfirmed);
    expect((await h(revoke("ana-desktop", as("token-ana-phone")))).status).toBe(500);
    expect(sockets.stopSession).toHaveBeenCalledExactlyOnceWith("ana", "ana-desktop");

    const { resolveAccountSession, accountSessions } = sessionTable([
      {
        userId: "ana",
        sessionId: "ana-phone",
        token: "t",
        createdAtMs: 1,
        userAgent: null,
        clientKind: "phone",
      },
    ]);
    const revoked = vi.fn();
    const respond = createAccountSessionRoutes({
      storage,
      resolveAccountSession: resolveAccountSession!,
      sessions: { ...accountSessions!, revoke: unconfirmed },
      feedWaits: { wakeAccount: vi.fn() },
      nowMs: Date.now,
      sockets,
      revoked,
    });
    await expect(
      respond(revoke("ana-desktop", as("t")), {
        route: "account-session-revoke",
        sessionId: "ana-desktop",
      }),
    ).rejects.toThrow("unconfirmed");
    expect(revoked).toHaveBeenCalledExactlyOnceWith("ana", "ana-desktop");
  });

  it("answers another account's session, a missing one, and an impossible ID with the same bytes", async () => {
    const { rows, h } = await relay();
    const missing = await denialBytes(await h(revoke("nobody", as("token-ana-phone"))));
    expect(await denialBytes(await h(revoke("ben-phone", as("token-ana-phone"))))).toBe(missing);
    expect(await denialBytes(await h(revoke("ben phone", as("token-ana-phone"))))).toBe(missing);
    expect(
      await denialBytes(
        await h(
          new Request("http://relay.test/sync/account/sessions/ben-phone", {
            ...as("token-ana-phone"),
            method: "POST",
          }),
        ),
      ),
    ).toBe(missing);
    expect(rows.map((row) => row.sessionId)).toContain("ben-phone");
    expect((await h(list(as("token-ben-phone")))).status).toBe(200);
  });
});
