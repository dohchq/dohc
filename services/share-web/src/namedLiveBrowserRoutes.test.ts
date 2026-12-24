import { getCookies } from "better-auth/cookies";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UnauthorizedError, type ResolveActor } from "@dohc/workspace-auth/session";
import { createSyncRelayHandler } from "../../sync-relay/src/server";
import { testStorage, closeTestStorages } from "../../sync-relay/src/testing";
import { createNamedLiveBrowserClient } from "./namedLiveBrowserClient";
import { createShareWebApplication } from "./server";

const origin = "https://share.example.test",
  exchangeKey = "named-bootstrap-test-exchange-key-32-characters";
const cookieName = getCookies({ baseURL: origin }).sessionToken.name;
const preferenceCookieName = getCookies({ baseURL: origin }).dontRememberToken.name;
const transport = {
  maxPendingRequests: 2,
  maxRequestBytes: 1038,
  maxResponseBytes: 4152,
  timeoutMs: 1000,
};
const relayLimits = { ...transport, maxSessions: 4, retentionMs: 60000 };
const cookie = (user: string) => `${cookieName}=${user}`;
function request(
  body: unknown = { grantId: "alice-grant" },
  user = "alice",
  changes: RequestInit = {},
) {
  return new Request(`${origin}/api/live/named-session`, {
    method: "POST",
    body: JSON.stringify(body),
    headers: {
      host: "share.example.test",
      origin,
      "content-type": "application/json",
      cookie: cookie(user),
    },
    ...changes,
  });
}

async function fixture(
  resolve?: ResolveActor,
  options: {
    maxSessions?: number;
    maxPendingRequests?: number;
    timeoutMs?: number;
    retentionMs?: number;
    checkIntervalMs?: number;
    nowMs?: () => number;
  } = {},
  access = "edit",
  lookups: {
    lookupVerifiedUserEmail?: (userId: string) => Promise<string | null> | string | null;
    lookupUserEmail?: (userId: string) => Promise<string | null> | string | null;
  } = {},
) {
  const storage = await testStorage();
  storage.workspaces.claim({ workspaceId: "workspace", ownerUserId: "owner", createdAtMs: 1 });
  for (const user of ["alice", "bob"])
    storage.createShare({
      share: {
        shareId: `${user}-share`,
        workspaceId: "workspace",
        granterUserId: "owner",
        selectorJson: JSON.stringify({ paths: ["docs"], versionId: null }),
        createdAtMs: 1,
      },
      grant: {
        grantId: `${user}-grant`,
        shareId: `${user}-share`,
        principalKind: "user",
        principalUserId: user,
        principalEmail: null,
        access,
        generation: 1,
        status: "active",
        createdAtMs: 1,
        revokedAtMs: null,
        parentGrantId: null,
      },
    });
  const resolveActor = vi.fn<ResolveActor>(
    resolve ??
      ((incoming, workspaceId) => {
        const value = incoming.headers.get("cookie");
        const userId = value === cookie("alice") ? "alice" : value === cookie("bob") ? "bob" : null;
        if (!userId) throw new UnauthorizedError();
        return { userId, workspaceId };
      }),
  );
  const { checkIntervalMs, nowMs, ...limits } = options;
  const relayOptions = {
    storage,
    resolveActor,
    ...lookups,
    shareWebOrigin: origin,
    relayExchangeKey: exchangeKey,
    namedBrowserSessionLimits: { ...relayLimits, ...limits },
    // One test clock stands for both the wall clock and the time that passed.
    nowMs,
    elapsedMs: nowMs,
  };
  let relay = createSyncRelayHandler(relayOptions);
  const forwarded: Request[] = [];
  const web = createShareWebApplication({
    relayUrl: "http://relay.invalid",
    publicRelayUrl: "https://relay.example.test",
    publicHosts: new Set(["share.example.test"]),
    relayExchangeKey: exchangeKey,
    accountAuth: { upstreamUrl: "http://auth.invalid", publicOrigin: origin },
    namedBrowserSessionLimits: {
      ...transport,
      timeoutMs: options.timeoutMs ?? transport.timeoutMs,
    },
    namedSessionCheckIntervalMs: checkIntervalMs,
    fetchRelay: async (incoming) => {
      forwarded.push(incoming.clone());
      return relay(incoming);
    },
  });
  return {
    storage,
    resolveActor,
    web,
    forwarded,
    relay: (incoming: Request) => relay(incoming),
    restart: () => {
      relay = createSyncRelayHandler(relayOptions);
    },
  };
}

afterEach(async () => {
  vi.useRealTimers();
  await closeTestStorages();
});

describe("named browser HTTP bootstrap and private resolution", () => {
  function seedPendingInvite(storage: Awaited<ReturnType<typeof fixture>>["storage"]) {
    storage.createShare({
      share: {
        shareId: "pending-share",
        workspaceId: "workspace",
        granterUserId: "owner",
        selectorJson: JSON.stringify({ paths: ["docs"], versionId: null }),
        createdAtMs: 1,
      },
      grant: {
        grantId: "pending-grant",
        shareId: "pending-share",
        principalKind: "email",
        principalUserId: null,
        principalEmail: "invited@example.test",
        access: "edit",
        generation: 1,
        status: "active",
        createdAtMs: 1,
        revokedAtMs: null,
        parentGrantId: null,
      },
    });
  }

  it.each([
    {
      label: "verified invited account",
      user: "alice",
      verifiedEmail: "invited@example.test",
      status: 200,
    },
    {
      label: "wrong verified account",
      user: "bob",
      verifiedEmail: "bob@example.test",
      status: 404,
    },
    { label: "unverified invited account", user: "alice", verifiedEmail: null, status: 404 },
  ])(
    "claims pending email invites only for the $label",
    async ({ user, verifiedEmail, status }) => {
      const lookupVerifiedUserEmail = vi.fn(() => verifiedEmail);
      const f = await fixture(undefined, {}, "edit", {
        lookupVerifiedUserEmail,
        lookupUserEmail: () => "invited@example.test",
      });
      seedPendingInvite(f.storage);
      const response = await f.web.handle(request({ grantId: "pending-grant" }, user));
      expect(response.status).toBe(status);
      expect(f.resolveActor).toHaveBeenCalledTimes(1);
      expect(lookupVerifiedUserEmail).toHaveBeenCalledExactlyOnceWith(user);
      if (status === 200) {
        const { discriminator } = (await response.json()) as { discriminator: string };
        expect(f.storage.getShareGrant("pending-grant")).toMatchObject({
          principalKind: "user",
          principalUserId: "alice",
          principalEmail: null,
        });
        expect(await f.web.resolveNamedBrowserSession(request(), discriminator)).toEqual({
          kind: "named",
          userId: "alice",
          workspaceId: "workspace",
          shareId: "pending-share",
          grantId: "pending-grant",
        });
      } else {
        expect(f.storage.getShareGrant("pending-grant")).toMatchObject({
          principalKind: "email",
          principalUserId: null,
        });
        expect(
          (
            await f.relay(
              new Request("http://relay.invalid/sync/shares", {
                headers: { cookie: cookie(user) },
              }),
            )
          ).status,
        ).toBe(200);
        expect(f.storage.getShareGrant("pending-grant")).toMatchObject({
          principalKind: "email",
          principalUserId: null,
        });
        expect((await f.web.handle(request({ grantId: "pending-grant" }, user))).status).toBe(404);
      }
    },
  );

  it("does not claim a pending email invite for a mismatched workspace", async () => {
    const lookupVerifiedUserEmail = vi.fn(() => "invited@example.test");
    const f = await fixture(() => ({ userId: "alice", workspaceId: "other" }), {}, "edit", {
      lookupVerifiedUserEmail,
    });
    seedPendingInvite(f.storage);
    expect((await f.web.handle(request({ grantId: "pending-grant" }))).status).toBe(404);
    expect(lookupVerifiedUserEmail).not.toHaveBeenCalled();
    expect(f.storage.getShareGrant("pending-grant")).toMatchObject({
      principalKind: "email",
      principalUserId: null,
    });
  });

  it("ignores valueless cookie suffixes and preserves only recognized account cookies", async () => {
    const f = await fixture((incoming) => {
      expect(incoming.headers.get("cookie")).toBe(
        `${cookie("alice")}; ${preferenceCookieName}=signed-preference`,
      );
      expect(incoming.headers.has("authorization")).toBe(false);
      return { userId: "alice", workspaceId: "workspace" };
    });
    const incoming = request();
    incoming.headers.set(
      "cookie",
      `${cookieName}X; ${cookie("alice")}; ${preferenceCookieName}=signed-preference; unrelated=secret`,
    );
    incoming.headers.set("authorization", "Bearer other-user");
    const response = await f.web.handle(incoming);
    expect(response.status).toBe(200);
    const { discriminator } = (await response.json()) as { discriminator: string };
    expect(await f.web.resolveNamedBrowserSession(incoming, discriminator)).toMatchObject({
      userId: "alice",
    });
    for (const duplicate of [cookie("alice"), `${preferenceCookieName}=another-preference`]) {
      const repeated = request();
      repeated.headers.set(
        "cookie",
        `${cookie("alice")}; ${preferenceCookieName}=signed-preference; ${duplicate}`,
      );
      expect((await f.web.handle(repeated)).status).toBe(404);
    }
    const valueless = request();
    valueless.headers.set("cookie", `${cookieName}X`);
    expect((await f.web.handle(valueless)).status).toBe(404);
    expect(f.resolveActor).toHaveBeenCalledTimes(2);
  });

  it("derives route scope from SQLite and forwards only the account cookie through the service boundary", async () => {
    const f = await fixture();
    const incoming = request();
    incoming.headers.set("cookie", `${cookie("alice")}; dohc_link=secret; dohc_profile=secret`);
    incoming.headers.set("authorization", "Bearer bob");
    incoming.headers.set("x-user-id", "bob");
    incoming.headers.set("x-dohc-relay-exchange-key", "forged");
    const response = await f.web.handle(incoming);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("set-cookie")).toBeNull();
    const issued = (await response.json()) as { discriminator: string; expiresAtMs: number };
    expect(Object.keys(issued).sort()).toEqual(["discriminator", "expiresAtMs"]);
    expect(issued.discriminator).toMatch(/^[A-Za-z0-9_-]{12}$/u);
    expect(f.forwarded[0]!.headers.get("cookie")).toBe(cookie("alice"));
    expect(f.forwarded[0]!.headers.get("x-dohc-relay-exchange-key")).toBe(exchangeKey);
    expect(f.forwarded[0]!.headers.get("authorization")).toBeNull();
    expect(f.forwarded[0]!.headers.get("x-user-id")).toBeNull();
    expect(f.resolveActor.mock.calls[0]![1]).toBe("workspace");
    expect(await f.web.resolveNamedBrowserSession(request(), issued.discriminator)).toEqual({
      kind: "named",
      userId: "alice",
      workspaceId: "workspace",
      shareId: "alice-share",
      grantId: "alice-grant",
    });
    expect(
      await f.web.resolveNamedBrowserSession(request({}, "bob"), issued.discriminator),
    ).toBeNull();
    f.restart();
    expect(await f.web.resolveNamedBrowserSession(request(), issued.discriminator)).toBeNull();
  });

  it("rejects forged scope, other grants, non-Edit grants, bad cookies, and missing configuration", async () => {
    const f = await fixture();
    for (const body of [
      { grantId: "alice-grant", userId: "bob" },
      { grantId: "alice-grant", workspaceId: "forged" },
      { grantId: "alice-grant", shareId: "bob-share" },
      { grantId: "bob-grant" },
      { grantId: "missing" },
    ]) {
      expect((await f.web.handle(request(body))).status).toBe(404);
    }
    const duplicate = request();
    duplicate.headers.set("cookie", `${cookie("alice")}; ${cookie("bob")}`);
    expect((await f.web.handle(duplicate)).status).toBe(404);
    const linkOnly = request();
    linkOnly.headers.set("cookie", "dohc_link=secret");
    expect((await f.web.handle(linkOnly)).status).toBe(404);
    expect((await f.web.handle(request({}, "unknown"))).status).toBe(404);
    const viewOnly = await fixture(undefined, {}, "view");
    expect((await viewOnly.web.handle(request())).status).toBe(404);
    const disabled = createShareWebApplication({
      relayUrl: "http://relay.invalid",
      publicRelayUrl: "https://relay.example.test",
      publicHosts: new Set(["share.example.test"]),
    });
    expect((await disabled.handle(request())).status).toBe(404);
    expect(await disabled.resolveNamedBrowserSession(request(), "abcdefghijkl")).toBeNull();
  });

  it("rejects missing or hostile origin, private exchange bypass, and malformed request bodies", async () => {
    const f = await fixture();
    for (const value of [null, "https://other.test", "null"]) {
      const incoming = request();
      if (value === null) incoming.headers.delete("origin");
      else incoming.headers.set("origin", value);
      expect((await f.web.handle(incoming)).status).toBe(404);
    }
    const crossSite = request();
    crossSite.headers.set("sec-fetch-site", "cross-site");
    expect((await f.web.handle(crossSite)).status).toBe(404);
    const badHost = request();
    badHost.headers.set("host", "other.test");
    expect((await f.web.handle(badHost)).status).toBe(404);
    for (const path of ["/sync/live/named-sessions", "/sync/live/named-sessions/resolve"]) {
      expect(
        (
          await f.relay(
            new Request(`http://relay.invalid${path}`, {
              method: "POST",
              body: "{}",
              headers: { origin, "content-type": "application/json", cookie: cookie("alice") },
            }),
          )
        ).status,
      ).toBe(404);
    }
    expect(
      (
        await f.web.handle(
          request(undefined, "alice", { body: "x".repeat(transport.maxRequestBytes + 1) }),
        )
      ).status,
    ).toBe(404);
    expect((await f.web.handle(request(undefined, "alice", { body: "{" }))).status).toBe(404);
    expect(f.resolveActor).not.toHaveBeenCalled();
  });

  it("rechecks revocation for bootstrap and private resolution without registering a document", async () => {
    const f = await fixture();
    const response = await f.web.handle(request());
    const { discriminator } = (await response.json()) as { discriminator: string };
    expect(
      f.storage.revokeShareGrant({ shareId: "alice-share", grantId: "alice-grant", revokedAtMs: 2 })
        .ok,
    ).toBe(true);
    expect((await f.web.handle(request())).status).toBe(404);
    expect(await f.web.resolveNamedBrowserSession(request(), discriminator)).toBeNull();
    expect(f.storage.getLiveHostControl()).toBeNull();
  });

  it("refuses a grant revoked while cookie authentication is pending", async () => {
    let finish!: () => void, started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const f = await fixture(async (_incoming, workspaceId) => {
      started();
      await blocked;
      return { userId: "alice", workspaceId };
    });
    const waiting = f.web.handle(request());
    await entered;
    expect(
      f.storage.revokeShareGrant({ shareId: "alice-share", grantId: "alice-grant", revokedAtMs: 2 })
        .ok,
    ).toBe(true);
    finish();
    expect((await waiting).status).toBe(404);
  });

  it.each([
    ["is busy", async () => new Response("busy", { status: 503 }), 1000],
    ["limits the account", async () => Response.json({ ok: false }, { status: 429 }), 1000],
    ["cannot be reached", () => Promise.reject(new Error("connection refused")), 1000],
    ["does not answer in time", () => new Promise<Response>(() => {}), 20],
  ])("asks the page to try again when the relay %s", async (_, fetchRelay, timeoutMs) => {
    const client = createNamedLiveBrowserClient({
      relayUrl: "http://relay.invalid",
      publicOrigin: origin,
      exchangeKey,
      limits: { ...transport, timeoutMs },
      fetchRelay,
    });
    const response = await client.bootstrap(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ok: false, error: "unavailable" });
    expect(await client.resolve(request(), "abcdefghijkl")).toBeNull();
  });
});
