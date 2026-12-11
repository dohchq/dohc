import { describe, expect, it, vi } from "vitest";
import {
  accountDeletionKey,
  ACCOUNT_DELETION_KEY_HEADER,
  ACCOUNT_DELETION_PATH,
} from "@dohc/security-contract/account-deletion";
import {
  createShareWebApplication,
  LINK_SESSION_RENEWAL_GRACE_MS,
  type CreateShareWebApplicationOptions,
} from "./server";

const host = "share.example.test";
const capability = Buffer.alloc(32, 1).toString("base64url");
const renewed = Buffer.alloc(32, 2).toString("base64url");
const profile = Buffer.alloc(32, 3).toString("base64url");
const secret = Buffer.alloc(32, 4).toString("base64url");

function request(path: string, init: RequestInit = {}) {
  return new Request(`https://${host}${path}`, {
    ...init,
    headers: { host, ...Object.fromEntries(new Headers(init.headers)) },
  });
}

function fixture(options: Partial<CreateShareWebApplicationOptions> = {}) {
  let now = 1_000;
  const fetchRelay = vi.fn(async (req: Request) => {
    const path = new URL(req.url).pathname;
    return path === "/sync/link-exchange" || path === "/sync/link-refresh"
      ? Response.json({
          ok: true,
          grantId: "grant-alpha",
          capabilityToken: path === "/sync/link-refresh" ? renewed : capability,
          capabilityExpiresAtMs: now + 2_700_000,
        })
      : Response.json({ ok: true });
  });
  const application = createShareWebApplication({
    relayUrl: "http://relay.test",
    publicRelayUrl: "https://relay.test",
    publicHosts: new Set([host]),
    newProfileSecret: () => profile,
    nowMs: () => now,
    fetchRelay,
    ...options,
  });
  return {
    application,
    fetchRelay,
    setNow: (value: number) => {
      now = value;
    },
    async exchange() {
      const response = await application.handle(
        request("/api/exchange", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ secret }),
        }),
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as { session: string };
      expect(body).toEqual({ ok: true, session: expect.any(String) });
      const { session } = body;
      expect(response.headers.get("set-cookie")).not.toContain("grant-alpha");
      const pairs = response.headers.getSetCookie().map((value) => value.split(";", 1)[0]!);
      return { session, cookie: pairs.join("; "), pairs };
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

const signal = () => new AbortController().signal;

describe("link browser credential material", () => {
  it("uses the HTTP exchange session and returns owned scalar material", async () => {
    const f = fixture();
    const { session, cookie } = await f.exchange();
    const resolve = () => f.application.resolveLinkBrowserMaterial(session, cookie, signal());
    const material = await resolve();
    expect(material).toEqual({
      ok: true,
      grantId: "grant-alpha",
      capabilityToken: capability,
      profileSecret: profile,
      setCookie: null,
      currentCapability: expect.any(Function),
    });
    if (!material.ok) throw new Error("missing material");
    material.grantId = "changed";
    material.capabilityToken = "changed";
    material.profileSecret = "changed";
    expect(await resolve()).toEqual({
      ok: true,
      grantId: "grant-alpha",
      capabilityToken: capability,
      profileSecret: profile,
      setCookie: null,
      currentCapability: expect.any(Function),
    });
    expect(f.fetchRelay).toHaveBeenCalledTimes(1);
  });

  it.each([null, "", "bad", "abcdefghijkl="])(
    "refuses missing browser credentials: %s",
    async (cookie) => {
      const f = fixture();
      const { session } = await f.exchange();
      expect(await f.application.resolveLinkBrowserMaterial(session, cookie, signal())).toEqual({
        ok: false,
        status: 404,
      });
      expect(f.fetchRelay).toHaveBeenCalledTimes(1);
    },
  );

  it("requires the existing profile and rejects invalid discriminators without refresh", async () => {
    const f = fixture();
    const { session, pairs, cookie } = await f.exchange();
    f.setNow(901_001);
    for (const value of [pairs[0]!, `${pairs[0]}; dohc_share_profile_${session}=invalid`]) {
      expect(await f.application.resolveLinkBrowserMaterial(session, value, signal())).toEqual({
        ok: false,
        status: 404,
      });
    }
    for (const value of ["", `${session} `, `../${session}`]) {
      expect(await f.application.resolveLinkBrowserMaterial(value, cookie, signal())).toEqual({
        ok: false,
        status: 404,
      });
    }
    expect(f.fetchRelay).toHaveBeenCalledTimes(1);
  });

  it("refuses after the renewal grace period without contacting the relay", async () => {
    const f = fixture();
    const { session, cookie } = await f.exchange();
    f.setNow(2_701_001 + LINK_SESSION_RENEWAL_GRACE_MS);
    expect(await f.application.resolveLinkBrowserMaterial(session, cookie, signal())).toEqual({
      ok: false,
      status: 404,
    });
    expect(f.fetchRelay).toHaveBeenCalledTimes(1);
  });

  it("refuses a session evicted while its refresh is pending", async () => {
    const f = fixture({ maxSessions: 1 });
    const first = await f.exchange();
    f.setNow(901_001);
    const started = deferred<void>();
    const response = deferred<Response>();
    const defaultFetch = f.fetchRelay.getMockImplementation()!;
    f.fetchRelay.mockImplementation(async (req) => {
      if (new URL(req.url).pathname !== "/sync/link-refresh") return defaultFetch(req);
      started.resolve();
      return response.promise;
    });
    const material = f.application.resolveLinkBrowserMaterial(
      first.session,
      first.cookie,
      signal(),
    );
    await started.promise;
    await f.exchange();
    response.resolve(
      Response.json({
        ok: true,
        grantId: "grant-alpha",
        capabilityToken: renewed,
        capabilityExpiresAtMs: 1_801_001,
      }),
    );
    expect(await material).toEqual({ ok: false, status: 404 });
  });
});

describe("a link session after share-web restarts", () => {
  const sessionSealKey = Buffer.alloc(32, 9).toString("base64url");
  // Each fixture is one share-web process with its own memory, so a second one is share-web after a restart.
  const started = (options: Partial<CreateShareWebApplicationOptions> = {}) =>
    fixture({ sessionSealKey, ...options });
  const material = (f: ReturnType<typeof fixture>, session: string, cookie: string) =>
    f.application.resolveLinkBrowserMaterial(session, cookie, signal());
  const meta = (f: ReturnType<typeof fixture>, session: string, cookie: string) =>
    f.application.handle(
      request("/api/view/meta", { headers: { cookie, "x-dohc-link-session": session } }),
    );
  const relayPaths = (f: ReturnType<typeof fixture>) =>
    f.fetchRelay.mock.calls.map(([sent]) => new URL(sent.url).pathname);
  const refusal = { ok: false, status: 404 };

  it("goes on in a share-web started with the same seal key, without a new exchange", async () => {
    const { session, cookie } = await started().exchange();
    const restarted = started();
    expect(await material(restarted, session, cookie)).toMatchObject({
      ok: true,
      grantId: "grant-alpha",
      capabilityToken: capability,
    });
    expect((await meta(restarted, session, cookie)).status).toBe(200);
    expect(relayPaths(restarted)).not.toContain("/sync/link-exchange");
  });

  // Each cookie is refused by the share-web that made it and by the one after a restart, with no question to the relay.
  it.each([
    [
      "changed",
      (cookie: string) =>
        cookie.replace(/\.([A-Za-z0-9_-])/u, (_, first) => `.${first === "A" ? "B" : "A"}`),
    ],
    ["cut short", (cookie: string) => cookie.replace(/[A-Za-z0-9_-]{4};/u, ";")],
    ["removed", (cookie: string) => cookie.replace(/\.[A-Za-z0-9_-]+/u, "")],
    [
      "moved to another session token",
      (cookie: string) => cookie.replace(/=[A-Za-z0-9_-]+\./u, `=${"t".repeat(43)}.`),
    ],
  ])("refuses a cookie with its seal %s", async (_name, change) => {
    const before = started();
    const { session, cookie } = await before.exchange();
    const changed = change(cookie);
    expect(changed).not.toBe(cookie);
    const restarted = started();
    for (const f of [before, restarted]) {
      f.fetchRelay.mockClear();
      expect(await material(f, session, changed)).toEqual(refusal);
      expect((await meta(f, session, changed)).status).toBe(404);
      expect(f.fetchRelay).not.toHaveBeenCalled();
    }
  });

  it("refuses a seal made with another seal key, or for another link", async () => {
    const { session, cookie } = await started().exchange();
    const otherKey = started({ sessionSealKey: Buffer.alloc(32, 8).toString("base64url") });
    expect(await material(otherKey, session, cookie)).toEqual(refusal);
    const otherLink = "abcdefghijkl";
    const moved = cookie.replaceAll(session, otherLink);
    expect(await material(started(), otherLink, moved)).toEqual(refusal);
  });

  it("refuses a seal once its renewal time has passed", async () => {
    const { session, cookie } = await started().exchange();
    const restarted = started();
    restarted.setNow(1_000 + 2_700_000 + LINK_SESSION_RENEWAL_GRACE_MS + 1);
    expect(await material(restarted, session, cookie)).toEqual(refusal);
  });

  it("stays out once the restarted share-web deleted its account's links", async () => {
    const { session, cookie } = await started().exchange();
    const relayExchangeKey = Buffer.alloc(32, 7).toString("base64url");
    const restarted = started({ relayExchangeKey, internalHosts: new Set(["share-web:1790"]) });
    expect(await material(restarted, session, cookie)).toMatchObject({ ok: true });
    const deleted = await restarted.application.handle(
      new Request(`http://share-web:1790${ACCOUNT_DELETION_PATH}`, {
        method: "POST",
        headers: {
          host: "share-web:1790",
          "content-type": "application/json",
          [ACCOUNT_DELETION_KEY_HEADER]: accountDeletionKey(relayExchangeKey),
        },
        body: JSON.stringify({
          userId: "deleted",
          workspaceIds: [],
          grantIds: ["grant-alpha"],
          publicationIds: [],
        }),
      }),
    );
    expect(deleted.status).toBe(200);
    expect(await material(restarted, session, cookie)).toEqual(refusal);
  });
});
