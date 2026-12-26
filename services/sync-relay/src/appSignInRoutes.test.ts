import { TokenBucketLimiter } from "@dohc/service-http";
import type { AppAuth } from "@dohc/workspace-auth/appAuth";
import { UnauthorizedError } from "@dohc/workspace-auth/session";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppSignIn } from "./appSignInRoutes";
import { errorResponse } from "./errors";
import { fenceAccount, initializeAccountDeletion } from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import { closeTestStorages, testStorage } from "./testing";

const ORIGIN = "https://share.test";
const PUB = "a".repeat(64);
const PROFILE = "P".repeat(43);

afterEach(closeTestStorages);

function makeFixture(options: { emails?: boolean; appSignIn?: boolean } = {}) {
  const issued: Array<{ email: string; workspaceId: string; appScopeId: string }> = [];
  const appAuth = {
    issueSessionForEmail: vi.fn(
      async (input: { email: string; workspaceId: string; appScopeId: string }) => {
        issued.push(input);
        return {
          ok: true as const,
          appUserId: "00000000-0000-4000-8000-000000000001",
          email: input.email.trim().toLowerCase(),
          sessionToken: "S".repeat(43),
          expiresAtMs: 999_999,
        };
      },
    ),
    verifyCode: vi.fn(async (input: { email: string }) => ({
      ok: true as const,
      appUserId: "00000000-0000-4000-8000-000000000001",
      email: input.email.trim().toLowerCase(),
      sessionToken: "V".repeat(43),
      expiresAtMs: 999_999,
    })),
    sendCode: vi.fn(async () => ({ ok: true as const })),
    resolveSession: vi.fn(async () => null),
    signOut: vi.fn(async () => {}),
    listUsers: vi.fn(async () => ({ users: [] })),
    removeUser: vi.fn(async () => false),
  } as unknown as AppAuth;

  return { issued, appAuth, options };
}

describe("appSignInRoutes account step", () => {
  it("issues an app session via step=account with verified browser session and expectedUserId, refuses mismatch/fenced/non-browser/cookie-on-other-steps", async () => {
    const storage = (await testStorage()) as StorageContext;
    initializeAccountDeletion(storage, "k".repeat(32));
    storage.workspaces.claim({ workspaceId: "ws-1", ownerUserId: "owner", createdAtMs: 1 });
    storage.tx(() => {
      storage.db
        .prepare(
          `INSERT INTO sync_relay_shares (share_id, workspace_id, granter_user_id, selector_json, created_at_ms)
           VALUES ('share-1', 'ws-1', 'owner', '{"paths":["app"],"versionId":null}', 1)`,
        )
        .run();
    });

    const f = makeFixture({ emails: false });
    const authorizeLinkAppPublication = vi
      .spyOn(storage, "authorizeLinkAppPublication")
      .mockReturnValue({
        shareId: "share-1",
        descriptor: { signIn: true },
      } as never);

    const route = createAppSignIn({
      storage,
      appAuth: f.appAuth,
      emails: false,
      limits: { maxFiles: 10, maxMetadataBytes: 1024, maxBundleBytes: 1024 },
      linkKey: "link-secret-key-of-32-characters!!",
      nowMs: () => 100,
      fromShareWeb: (req) => !req.headers.has("cookie") && req.headers.get("origin") === ORIGIN,
      fromShareWebForAccount: (req) =>
        req.headers.has("cookie") && req.headers.get("origin") === ORIGIN,
      resolveAccountSession: async (req) => {
        // Must receive a cookie-only synthetic request (no authorization header).
        expect(req.headers.has("authorization")).toBe(false);
        const raw = req.headers.get("cookie")?.replace(/^session=/, "") ?? "";
        if (raw === "db-down") throw new Error("postgres connection refused");
        const [userId, sessionId, clientKind] = raw.split(":");
        if (!userId || !sessionId || !clientKind) throw new UnauthorizedError();
        return {
          userId,
          sessionId,
          clientKind: clientKind as "browser" | "phone" | "desktop",
          expiresAtMs: 999_999,
        };
      },
      lookupVerifiedUserEmail: async (userId) => (userId === "ana" ? "ana@dohc.test" : null),
      requireLinkRead: () => ({
        capability: {
          session: { capabilityHash: "cap-hash" },
          shareId: "share-1",
          grantId: "g1",
        } as never,
      }),
      capabilityLimiter: new TokenBucketLimiter(100, 100, 100),
      grantLimiter: new TokenBucketLimiter(100, 100, 100),
    });

    const call = async (
      step: "account" | "code" | "verify" | "session",
      body: unknown,
      headers: Record<string, string | null> = {},
    ) => {
      const h = new Headers({
        origin: ORIGIN,
        "content-type": "application/json",
        "x-dohc-link-profile-secret": PROFILE,
        "x-dohc-relay-client-ip": "203.0.113.10",
        ...(step === "account" ? { cookie: "session=ana:s1:browser" } : {}),
      });
      for (const [k, v] of Object.entries(headers)) {
        if (v === null) h.delete(k);
        else h.set(k, v);
      }
      const res = await route
        .respond(
          new Request(`http://relay.test/sync/link/app-publications/${PUB}/sign-in/${step}`, {
            method: "POST",
            headers: h,
            body: JSON.stringify(body),
          }),
          { route: "link-app-sign-in", publicationId: PUB, step },
        )
        .catch((err) => errorResponse(err));
      return {
        status: res.status,
        body: (await res.json().catch(() => null)) as Record<string, unknown> | null,
      };
    };

    // Account sign-in works even with emails disabled.
    const ok = await call("account", { expectedUserId: "ana" });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({
      appUserId: "00000000-0000-4000-8000-000000000001",
      email: "ana@dohc.test",
      sessionToken: "S".repeat(43),
    });
    const verified = await call("verify", { email: "ana@dohc.test", code: "123456" });
    expect(verified.status).toBe(200);
    expect(verified.body).toMatchObject({
      appUserId: "00000000-0000-4000-8000-000000000001",
      sessionToken: "V".repeat(43),
    });

    // Account switched in another tab -> 409 APP_SIGN_IN_ACCOUNT_CHANGED, never disclosing the other user's email.
    const switched = await call("account", { expectedUserId: "other-user" });
    expect(switched.status).toBe(409);
    expect(switched.body?.code).toBe("APP_SIGN_IN_ACCOUNT_CHANGED");

    // Non-browser session, missing cookie, wrong origin -> 404.
    expect(
      (await call("account", { expectedUserId: "ana" }, { cookie: "session=ana:s1:phone" })).status,
    ).toBe(404);
    expect((await call("account", { expectedUserId: "ana" }, { cookie: null })).status).toBe(404);
    expect(
      (await call("account", { expectedUserId: "ana" }, { origin: "https://evil.test" })).status,
    ).toBe(404);

    // Narrow cookie exception does NOT apply to verify/code steps.
    expect(
      (
        await call(
          "verify",
          { email: "ana@dohc.test", code: "123456" },
          { cookie: "session=ana:s1:browser" },
        )
      ).status,
    ).toBe(404);

    // Expired/invalid session cookie -> 409 APP_SIGN_IN_ACCOUNT_CHANGED.
    const expired = await call("account", { expectedUserId: "ana" }, { cookie: "session=bad" });
    expect(expired.status).toBe(409);
    expect(expired.body?.code).toBe("APP_SIGN_IN_ACCOUNT_CHANGED");

    // Transient backend/DB error rethrows (not falsely mapped to 409 sign-out).
    const dbDown = await call("account", { expectedUserId: "ana" }, { cookie: "session=db-down" });
    expect(dbDown.status).toBe(500);

    // A visitor's sign-in that can't be read -> 503, so nobody is signed out.
    vi.mocked(f.appAuth.resolveSession).mockRejectedValue(new Error("Query read timeout"));
    const signedIn = { "x-dohc-app-user-session": "S".repeat(43) };
    expect(await call("session", {}, signedIn)).toMatchObject({
      status: 503,
      body: { code: "server_busy" },
    });
    await expect(
      route.appUserOf(
        new Request("http://relay.test/", { headers: { origin: ORIGIN, ...signedIn } }),
        { shareId: "share-1" } as never,
      ),
    ).rejects.toMatchObject({ code: "server_busy" });

    // Fenced account -> 404.
    fenceAccount(storage, "k".repeat(32), "ana", "ana@dohc.test");
    expect((await call("account", { expectedUserId: "ana" })).status).toBe(404);

    authorizeLinkAppPublication.mockRestore();
  });
});
