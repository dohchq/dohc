import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { getCookies } from "better-auth/cookies";
import { APP_SESSION_MS, createAppLaunchHandler } from "./appLaunch";
import type { LinkBrowserMaterial } from "./server";
// Runs before a compressed document is handed back, as slow compression of a large document would allow.
const zlibHook = vi.hoisted(() => ({
  beforeGzipDone: undefined as (() => Promise<void>) | undefined,
}));
vi.mock("node:zlib", async (importOriginal) => {
  const zlib = await importOriginal<typeof import("node:zlib")>();
  return {
    ...zlib,
    gzip: (input: string, done: (error: Error | null, result: Buffer) => void) =>
      zlib.gzip(input, async (error, result) => {
        await zlibHook.beforeGzipDone?.();
        done(error, result);
      }),
  };
});
const config = { viewerOrigin: "https://viewer.example.com", appDomain: "example.net" },
  publicationId = "a".repeat(64);
function fixture(
  hold: () => Promise<void> = async () => {},
  appDomain = config.appDomain,
  exchangeKey?: string,
) {
  let signIn: ((step: string, request: Request) => Promise<Response>) | undefined,
    plain = false;
  let renewal: ((signal: AbortSignal) => Promise<LinkBrowserMaterial>) | undefined;
  let now = 1000000,
    revision = 1,
    active = true,
    capability = "server-capability";
  const requests: Request[] = [];
  const bytes = Buffer.from("document.getElementById('root').textContent='App loaded';");
  const file = {
    path: "bundle.js",
    sha256: createHash("sha256").update(bytes).digest("hex"),
    byteLength: bytes.length,
    contentType: "text/javascript; charset=utf-8",
  };
  const handler = createAppLaunchHandler({
    config: { ...config, appDomain },
    relayUrl: "https://relay.example.org",
    nowMs: () => now,
    ...(exchangeKey ? { exchangeKey } : {}),
    resolveMaterial: async (_d, c, signal) =>
      renewal
        ? renewal(signal)
        : c?.split("; ").includes("viewer=session")
          ? {
              ok: true,
              capabilityToken: "server-capability",
              profileSecret: "server-profile",
              setCookie: null,
              currentCapability: async () => capability,
            }
          : { ok: false, status: 404 },
    fetchRelay: async (r) => {
      requests.push(r);
      await hold();
      if (r.headers.get("authorization") !== `LinkCapability ${capability}`)
        return new Response(null, { status: 401 });
      expect(r.headers.get("x-dohc-link-profile-secret")).toBe("server-profile");
      if (!active) return new Response(null, { status: 404 });
      const u = new URL(r.url);
      const step = /\/sign-in\/([a-z-]+)$/.exec(u.pathname)?.[1];
      if (step && signIn) return signIn(step, r);
      if (u.pathname.endsWith("/backend/invoke")) {
        const body = await r.json();
        // A row rule refuses a visitor who hasn't signed in.
        if (body.operation === "mine" && !r.headers.has("x-dohc-app-user-session"))
          return Response.json(
            { code: "sign_in_required", message: "Sign in to use this." },
            { status: 409 },
          );
        return body.authorityRevision === revision
          ? Response.json({ result: body.input, revision: 1, replayed: false })
          : new Response(null, { status: 404 });
      }
      if (u.pathname.endsWith("/blobs/" + file.sha256))
        return u.search === `?authorityRevision=${revision}`
          ? new Response(bytes, { headers: { "content-type": file.contentType } })
          : new Response(null, { status: 404 });
      return Response.json({
        publicationId,
        authorityRevision: revision,
        files: [file],
        ...(signIn && !plain ? { signIn: true } : {}),
      });
    },
  });
  const request = (url: string, body: string, headers: Record<string, string> = {}) =>
    new Request(url, { method: "POST", body, headers: { host: new URL(url).host, ...headers } });
  const issue = (cookie = "viewer=session") =>
    handler.handle(
      request(
        config.viewerOrigin + "/api/apps/launch",
        JSON.stringify({ discriminator: "abcdefghijkl", publicationId }),
        {
          origin: config.viewerOrigin,
          "content-type": "application/json",
          cookie,
        },
      ),
    );
  const redeem = (launch: { action: string; handoff: string }) =>
    handler.handle(
      request(launch.action, new URLSearchParams({ handoff: launch.handoff }).toString(), {
        origin: config.viewerOrigin,
        "content-type": "application/x-www-form-urlencoded",
      }),
    );
  return {
    handler,
    requests,
    request,
    issue,
    redeem,
    refresh() {
      capability = "fresh-capability";
    },
    revoke() {
      active = false;
    },
    narrow() {
      revision++;
    },
    advance(ms: number) {
      now += ms;
    },
    onSignIn(answer: (step: string, request: Request) => Promise<Response>) {
      signIn = answer;
    },
    /** The link's session ran out, so the relay must renew it. */
    onRenewal(answer: (signal: AbortSignal) => Promise<LinkBrowserMaterial>) {
      renewal = answer;
    },
    // The app doesn't let the link's visitors sign in.
    plainApp() {
      plain = true;
    },
  };
}
async function launch(f: ReturnType<typeof fixture>, viewerCookie?: string) {
  const issued = await f.issue(viewerCookie);
  expect(issued.status).toBe(200);
  const handoff = await issued.json();
  const response = await f.redeem(handoff);
  expect(response.status).toBe(200);
  const html = await response.text(),
    proof = /const proof="([A-Za-z0-9_-]{43})"/.exec(html)![1]!,
    cookie = response.headers.get("set-cookie")!.split(";")[0]!,
    origin = new URL(handoff.action).origin;
  const read = (path = "/document", custom: Record<string, string> = {}) =>
    f.handler.handle(
      f.request(origin + path, "", { origin, cookie, "x-dohc-app-proof": proof, ...custom }),
    );
  return { handoff, response, html, proof, cookie, origin, read };
}
it.each(["/collection", "/backend"])(
  "uses identical refusal headers for revoked, bad-cookie and unknown launches on %s",
  async (path) => {
    const f = fixture(),
      app = await launch(f);
    f.revoke();
    const body =
      path === "/collection"
        ? { id: "list", op: "collection.list", limit: 1 }
        : {
            id: "invoke",
            op: "backend.invoke",
            operation: "register",
            idempotencyKey: "attempt-1",
            input: {},
          };
    const send = (origin: string, cookie: string) =>
      f.handler.handle(
        f.request(origin + path, JSON.stringify(body), {
          origin,
          cookie,
          "x-dohc-app-proof": app.proof,
          "content-type": "application/json",
        }),
      );
    const responses = await Promise.all([
      send(app.origin, app.cookie),
      send(app.origin, "bad=cookie"),
      send("https://" + "z".repeat(43) + ".example.net", app.cookie),
    ]);
    for (const response of responses) {
      expect(response.status).toBe(404);
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(Object.fromEntries(response.headers)).toEqual(
        Object.fromEntries(responses[0]!.headers),
      );
      expect(await response.json()).toEqual({ ok: false, error: "not found" });
    }
  },
);

it("requires viewer cookies and exact origin", async () => {
  const f = fixture();
  for (const custom of [
    { origin: "null", cookie: "viewer=session" },
    { origin: config.viewerOrigin, cookie: "bad" },
  ] as Array<Record<string, string>>)
    expect(
      (
        await f.handler.handle(
          f.request(
            config.viewerOrigin + "/api/apps/launch",
            JSON.stringify({ discriminator: "abcdefghijkl", publicationId }),
            { ...custom, "content-type": "application/json" },
          ),
        )
      ).status,
    ).toBe(404);
  expect(f.requests).toHaveLength(0);
});
it("rechecks relay and keeps credentials out of opaque document", async () => {
  const f = fixture(),
    app = await launch(f);
  expect(app.response.headers.get("set-cookie")).toContain(
    "Secure; HttpOnly; SameSite=Strict; Path=/",
  );
  expect(app.html).toContain(
    "frame.sandbox='allow-scripts allow-forms allow-downloads allow-popups allow-popups-to-escape-sandbox';frame.allow='fullscreen';frame.allowFullscreen=true;",
  );
  expect(app.html).not.toContain("server-capability");
  expect(app.html).not.toContain("server-profile");
  const doc = await app.read();
  expect(doc.status).toBe(200);
  const text = await doc.text();
  expect(text).toContain("App loaded");
  expect(text).not.toContain(app.proof);
  expect(text).not.toContain(app.cookie);
  expect(f.requests).toHaveLength(5);
});
it("atomically consumes concurrent handoffs once", async () => {
  const f = fixture(),
    handoff = await (await f.issue()).json();
  expect(
    (await Promise.all([f.redeem(handoff), f.redeem(handoff)])).map((r) => r.status).sort(),
  ).toEqual([200, 404]);
});

it("refuses hostile null-origin handoffs, unrelated origins, and missing Origin", async () => {
  const f = fixture(),
    handoff = await (await f.issue()).json();
  const redeem = (
    body: string,
    headers: Record<string, string> = { origin: "null" },
    action = handoff.action,
  ) =>
    f.handler.handle(
      f.request(action, body, { "content-type": "application/x-www-form-urlencoded", ...headers }),
    );
  const body = new URLSearchParams({ handoff: handoff.handoff }).toString();
  for (const bad of [
    "",
    new URLSearchParams({ handoff: "Z".repeat(43) }).toString(),
    body + "&extra=yes",
  ])
    expect((await redeem(bad)).status).toBe(404);
  for (const headers of [{ origin: "https://unrelated.example.org" }, {}] as Array<
    Record<string, string>
  >)
    expect((await redeem(body, headers)).status).toBe(404);
  const other = await (await f.issue()).json();
  expect((await redeem(body, { origin: "null" }, other.action)).status).toBe(404);
  expect((await redeem(body)).status).toBe(200);
  const expired = await (await f.issue()).json();
  f.advance(30000);
  expect(
    (
      await redeem(
        new URLSearchParams({ handoff: expired.handoff }).toString(),
        { origin: "null" },
        expired.action,
      )
    ).status,
  ).toBe(404);
});
it("rechecks revoked and narrowed authority at redemption", async () => {
  for (const change of ["revoke", "narrow"] as const) {
    const f = fixture(),
      handoff = await (await f.issue()).json();
    f[change]();
    expect((await f.redeem(handoff)).status).toBe(404);
  }
});
it("rechecks revocation on document and status requests", async () => {
  const f = fixture(),
    app = await launch(f);
  f.revoke();
  expect((await app.read()).status).toBe(404);
  expect((await app.read("/status")).status).toBe(404);
});

it("requires proof cookie host and exact non-null origin", async () => {
  const f = fixture(),
    app = await launch(f);
  for (const custom of [
    { origin: "null" },
    { "x-dohc-app-proof": "" },
    { cookie: app.cookie + "; " + app.cookie },
    { origin: config.viewerOrigin },
    { host: "wrong.example.net" },
  ] as Array<Record<string, string>>)
    expect((await app.read("/document", custom)).status).toBe(404);
});
it("refuses cross-launch credentials", async () => {
  const f = fixture(),
    first = await launch(f),
    second = await launch(f);
  expect(first.origin).not.toBe(second.origin);
  expect(
    (await second.read("/document", { cookie: first.cookie, "x-dohc-app-proof": first.proof }))
      .status,
  ).toBe(404);
});
it("expires handoffs and sessions", async () => {
  const f = fixture(),
    handoff = await (await f.issue()).json();
  f.advance(30000);
  expect((await f.redeem(handoff)).status).toBe(404);
  const app = await launch(f);
  f.advance(APP_SESSION_MS - 1);
  expect((await app.read("/status")).status).toBe(204);
  f.advance(1);
  expect((await app.read("/status")).status).toBe(404);
});

it("routes backend requests through the isolated launch proof and current relay authority", async () => {
  const f = fixture(),
    app = await launch(f);
  expect(app.html).toContain("body.op.startsWith('backend.')?'/backend':'/collection'");
  const body = {
    id: "invoke",
    op: "backend.invoke",
    operation: "register",
    idempotencyKey: "attempt-1",
    input: { quantity: 2 },
  };
  const send = (custom: Record<string, string> = {}, payload: unknown = body, path = "/backend") =>
    f.handler.handle(
      f.request(app.origin + path, JSON.stringify(payload), {
        origin: app.origin,
        cookie: app.cookie,
        "x-dohc-app-proof": app.proof,
        "content-type": "application/json",
        ...custom,
      }),
    );
  const before = f.requests.length;
  for (const custom of [
    { origin: "null" },
    { cookie: "" },
    { "x-dohc-app-proof": "" },
    { host: "wrong.example.net" },
  ] as Array<Record<string, string>>)
    expect((await send(custom)).status).toBe(404);
  expect((await send({}, body, "/backend/invoke")).status).toBe(404);
  expect(f.requests).toHaveLength(before);
  expect((await send({}, { ...body, authorityRevision: 99 })).status).toBe(404);
  const response = await send();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ result: { quantity: 2 }, revision: 1, replayed: false });
  f.refresh();
  expect((await send()).status).toBe(200);
  expect(f.requests.at(-1)!.headers.get("authorization")).toBe("LinkCapability fresh-capability");
  f.narrow();
  expect((await send()).status).toBe(404);
  f.revoke();
  expect((await send()).status).toBe(404);
});

it("refresh refuses changed authority and never extends the original session deadline", async () => {
  for (const change of ["narrow", "revoke"] as const) {
    const f = fixture(),
      app = await launch(f);
    f[change]();
    expect(
      (
        await f.handler.handle(
          new Request(app.origin + "/bootstrap", {
            headers: { host: new URL(app.origin).host, cookie: app.cookie },
          }),
        )
      ).status,
    ).toBe(404);
  }
  const f = fixture(),
    app = await launch(f);
  f.advance(1790000);
  const refresh = () =>
    f.handler.handle(
      new Request(app.origin + "/bootstrap", {
        headers: { host: new URL(app.origin).host, cookie: app.cookie },
      }),
    );
  const refreshed = await refresh();
  expect(refreshed.status).toBe(200);
  expect(refreshed.headers.get("set-cookie")).toContain("Max-Age=10");
  f.advance(10000);
  expect((await refresh()).status).toBe(404);
});

it("drops a publication's launch and staged document when its owner is deleted", async () => {
  const f = fixture(),
    app = await launch(f);
  f.handler.deleteAccount("deleted-owner", [], [publicationId]);
  expect((await app.read()).status).toBe(404);
  expect((await f.redeem(app.handoff)).status).toBe(404);
});

it("keeps the launch page policy strict and its words free of link and workspace details", async () => {
  const app = await launch(fixture()),
    csp = app.response.headers.get("content-security-policy") ?? "";
  expect(csp.replace(/script-src [^;]+;/, "script-src HASHES;")).toBe(
    "default-src 'none'; script-src HASHES; style-src 'unsafe-inline'; connect-src https: http: wss: ws:; img-src data: blob: https: http:; font-src data: https: http:; media-src data: blob: https: http:; frame-src 'self'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  );
  expect(app.html.match(/<script/g)).toHaveLength(1);
  const script = /<script>([\s\S]*)<\/script>/.exec(app.html)?.[1] ?? "";
  expect(csp).toContain(
    `script-src 'sha256-${createHash("sha256").update(script).digest("base64")}' `,
  );
  const words = [/<title>([^<]*)</, /role="status"[^>]*>([^<]*)</, /frame\.title='([^']*)'/].map(
    (pattern) => pattern.exec(app.html)?.[1],
  );
  words.push(
    ...[...app.html.matchAll(/textContent=(?:'([^']*)'|"([^"]*)")/g)].map(
      (match) => match[1] ?? match[2],
    ),
  );
  expect(words).toEqual([
    "Shared app",
    "Opening app",
    "Shared app",
    "This app session ended. Reopen the share link.",
    "This app can't find its data. Ask the person who shared it with you.",
    "This app was updated. Reopen the share link to get the new version.",
    "This app stopped working. Tell the person who shared it with you.",
    "",
  ]);
  for (const detail of [
    publicationId,
    "abcdefghijkl",
    "server-capability",
    "server-profile",
    "viewer=session",
    "relay.example.org",
    "viewer.example.com",
  ])
    expect(app.html).not.toContain(detail);
});

const exchangeKey = "e".repeat(43),
  userToken = "u".repeat(43),
  userCookie = `__Host-dohc-app-user-abcdefghijkl=${userToken}`,
  accountCookie = `${getCookies({ baseURL: config.viewerOrigin }).sessionToken.name}=acct-session`,
  ada = { appUserId: "app-user-ada", email: "ada@example.test" };
function signInFixture(key: string | undefined = exchangeKey) {
  const f = fixture(undefined, undefined, key),
    calls: Array<{ step: string; body: string; headers: Headers }> = [];
  let user: typeof ada | null = ada,
    down = false,
    busy = false;
  f.onSignIn(async (step, r) => {
    const body = await r.text();
    calls.push({ step, body, headers: r.headers });
    const email = body ? JSON.parse(body).email : undefined;
    if (down || email === "down@example.test") return new Response(null, { status: 500 });
    // The relay's own read limit for the link, which answers before any sign-in step runs.
    if (busy)
      return Response.json(
        { ok: false, code: "link_read_rate_limited", error: "This link is busy." },
        { status: 429 },
      );
    if (step === "code")
      return email === "busy@example.test"
        ? Response.json(
            { ok: false, code: "APP_SIGN_IN_LIMITED", message: "Try again in 10 minutes." },
            { status: 429 },
          )
        : Response.json({ ok: true });
    if (step === "verify")
      return JSON.parse(body).code === "123456"
        ? Response.json({ ...ada, sessionToken: userToken, expiresAtMs: 1000000 + 3600_000 })
        : Response.json(
            { ok: false, code: "APP_SIGN_IN_CODE_WRONG", message: "That code isn't right." },
            { status: 400 },
          );
    if (step === "account") {
      const acctCookieName = getCookies({ baseURL: config.viewerOrigin }).sessionToken.name;
      if (r.headers.get("cookie") !== `${acctCookieName}=acct-session`)
        return Response.json(
          { ok: false, code: "APP_SIGN_IN_ACCOUNT_CHANGED", message: "Your dohc sign-in changed." },
          { status: 409 },
        );
      return JSON.parse(body).expectedUserId === "user-ada"
        ? Response.json({ ...ada, sessionToken: userToken, expiresAtMs: 1000000 + 3600_000 })
        : Response.json(
            {
              ok: false,
              code: "APP_SIGN_IN_ACCOUNT_CHANGED",
              message: "Your dohc sign-in changed.",
            },
            { status: 409 },
          );
    }
    if (step === "sign-out") {
      user = null;
      return new Response(null, { status: 204 });
    }
    return Response.json({
      user: r.headers.get("x-dohc-app-user-session") === userToken ? user : null,
    });
  });
  const signIn = (body: Record<string, unknown>, custom: Record<string, string | null> = {}) =>
    f.handler.handle(
      f.request(
        config.viewerOrigin + "/api/apps/sign-in",
        JSON.stringify({ discriminator: "abcdefghijkl", publicationId, ...body }),
        Object.fromEntries(
          Object.entries({
            origin: config.viewerOrigin,
            "content-type": "application/json",
            cookie: "viewer=session",
            "x-dohc-share-web-client-ip": "203.0.113.7",
            ...custom,
          }).filter((entry): entry is [string, string] => entry[1] !== null),
        ),
      ),
    );
  return {
    ...f,
    calls,
    signIn,
    endSession() {
      user = null;
    },
    breakRelay() {
      down = true;
    },
    busyRelay() {
      busy = true;
    },
  };
}
const sentToRelay = (call: { headers: Headers }) => ({
  origin: call.headers.get("origin"),
  key: call.headers.get("x-dohc-relay-exchange-key"),
  address: call.headers.get("x-dohc-relay-client-ip"),
  session: call.headers.get("x-dohc-app-user-session"),
});

it("signs a share-link visitor in on the viewer, and keeps the session in a cookie only the viewer reads", async () => {
  const f = signInFixture();
  const code = await f.signIn({ step: "code", email: ada.email });
  expect(code.status).toBe(200);
  expect(await code.json()).toEqual({ ok: true });
  expect(f.calls[0]!.step).toBe("code");
  expect(JSON.parse(f.calls[0]!.body)).toEqual({ email: ada.email });
  expect(sentToRelay(f.calls[0]!)).toEqual({
    origin: config.viewerOrigin,
    key: exchangeKey,
    address: "203.0.113.7",
    session: null,
  });

  const wrong = await f.signIn({ step: "verify", email: ada.email, code: "000000" });
  expect(wrong.status).toBe(400);
  expect(wrong.headers.get("set-cookie")).toBeNull();
  expect(await wrong.json()).toEqual({
    code: "APP_SIGN_IN_CODE_WRONG",
    message: "That code isn't right.",
  });
  const busy = await f.signIn({ step: "code", email: "busy@example.test" });
  expect(busy.status).toBe(429);
  expect(await busy.json()).toEqual({
    code: "APP_SIGN_IN_LIMITED",
    message: "Try again in 10 minutes.",
  });
  expect((await f.signIn({ step: "code", email: "down@example.test" })).status).toBe(503);

  const verified = await f.signIn({ step: "verify", email: ada.email, code: "123456" });
  expect(verified.status).toBe(200);
  expect(verified.headers.get("set-cookie")).toBe(
    `${userCookie}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=3600`,
  );
  expect(await verified.json()).toEqual({ email: ada.email });
  expect(JSON.parse(f.calls.at(-1)!.body)).toEqual({ email: ada.email, code: "123456" });

  const signedOut = await f.signIn(
    { step: "sign-out" },
    { cookie: `viewer=session; ${userCookie}` },
  );
  expect(signedOut.status).toBe(204);
  expect(signedOut.headers.get("set-cookie")).toBe(
    "__Host-dohc-app-user-abcdefghijkl=; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=0",
  );
  expect(f.calls.at(-1)!.step).toBe("sign-out");
  expect(sentToRelay(f.calls.at(-1)!).session).toBe(userToken);
  // Without a session, signing out only clears the cookie.
  const calls = f.calls.length;
  expect((await f.signIn({ step: "sign-out" })).status).toBe(204);
  expect(f.calls).toHaveLength(calls);
  f.breakRelay();
  expect(
    (await f.signIn({ step: "sign-out" }, { cookie: `viewer=session; ${userCookie}` })).status,
  ).toBe(503);
});

it("asks a visitor to try signing in again when the relay is down, never for a new link", async () => {
  const f = signInFixture();
  f.onSignIn(() => Promise.reject(new Error("connection refused")));
  expect((await f.signIn({ step: "code", email: ada.email })).status).toBe(503);
  f.onRenewal(async () => ({ ok: false, status: 503 }));
  expect((await f.signIn({ step: "code", email: ada.email })).status).toBe(503);
  // Opening the app from a link says nothing about why it failed.
  expect((await f.issue()).status).toBe(404);
});

describe("a sign-in that runs out of time or loses its app", () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterEach(() => void vi.useRealTimers());

  /** Leaves a sign-in waiting at one point. `finish` lets the relay answer there. */
  async function waitingAt(
    point: "renewal" | "answer" | "body",
    late: "fails" | "busy" | "yes",
    { step = "verify", status = 200 }: { step?: string; status?: number } = {},
  ) {
    const f = signInFixture();
    let finish!: () => void;
    let arrived!: () => void;
    const arrival = new Promise<void>((resolve) => (arrived = resolve));
    const held = new Promise<void>((resolve) => (finish = resolve));
    const wait = async () => {
      arrived();
      await held;
      if (late === "fails") throw new Error("connection reset");
    };
    const verified = { ...ada, sessionToken: userToken, expiresAtMs: 1000000 + 3600_000 };
    if (point === "renewal")
      f.onRenewal(async () => {
        await wait();
        return { ok: false, status: 503 };
      });
    else
      f.onSignIn(async () => {
        if (point === "answer") await wait();
        if (late === "busy") return new Response(null, { status: 503 });
        if (step === "sign-out") return new Response(null, { status: 204 });
        const bytes = new TextEncoder().encode(JSON.stringify(verified));
        return new Response(
          new ReadableStream(
            {
              async pull(controller) {
                if (point === "body") await wait();
                controller.enqueue(bytes);
                controller.close();
              },
            },
            // Nothing is read before share-web asks for it.
            { highWaterMark: 0 },
          ),
          { status },
        );
      });
    const answer = f.signIn(
      {
        code: { step, email: ada.email },
        verify: { step, email: ada.email, code: "123456" },
        account: { step, expectedUserId: "user-ada" },
        "sign-out": { step },
      }[step]!,
      { cookie: `viewer=session; ${userCookie}; ${accountCookie}` },
    );
    await arrival;
    return {
      answer,
      finish,
      outOfTime: () => vi.advanceTimersByTimeAsync(15_000),
      deleteApp: () => f.handler.deleteAccount("deleted-owner", [], [publicationId]),
    };
  }
  it.each([
    ["renewal", "fails"],
    ["renewal", "busy"],
    ["answer", "fails"],
    ["answer", "busy"],
    ["answer", "yes"],
    ["body", "fails"],
    ["body", "yes"],
  ] as const)(
    "refuses it when its app is deleted at the %s, which then %s",
    async (point, late) => {
      const signIn = await waitingAt(point, late);
      signIn.deleteApp();
      signIn.finish();
      expect((await signIn.answer).status).toBe(404);
    },
  );

  it.each([
    ["renewal", "fails"],
    ["renewal", "busy"],
    ["answer", "fails"],
    ["answer", "busy"],
    ["answer", "yes"],
  ] as const)(
    "refuses it when its app is deleted after its time ran out at the %s, which then %s",
    async (point, late) => {
      const signIn = await waitingAt(point, late);
      await signIn.outOfTime();
      signIn.deleteApp();
      signIn.finish();
      expect((await signIn.answer).status).toBe(404);
    },
  );

  it.each(["code", "account", "sign-out"])(
    "refuses the %s step when its app is deleted, before or after its time runs out",
    async (step) => {
      for (const outOfTime of [false, true])
        for (const late of ["fails", "busy", "yes"] as const) {
          const signIn = await waitingAt("answer", late, { step });
          if (outOfTime) await signIn.outOfTime();
          signIn.deleteApp();
          signIn.finish();
          const answer = await signIn.answer;
          expect(answer.status).toBe(404);
          expect(answer.headers.get("set-cookie")).toBeNull();
        }
    },
  );

  it.each(["code", "sign-out"])(
    "refuses the %s step when its app is deleted while the relay's failed answer closes",
    async (step) => {
      const f = signInFixture();
      let closing!: () => void, closed!: () => void;
      const started = new Promise<void>((resolve) => (closing = resolve));
      f.onSignIn(
        async () =>
          new Response(
            new ReadableStream({
              cancel: () => (closing(), new Promise<void>((resolve) => (closed = resolve))),
            }),
            { status: 500 },
          ),
      );
      const answer = f.signIn(step === "code" ? { step, email: ada.email } : { step }, {
        cookie: `viewer=session; ${userCookie}`,
      });
      await started;
      f.handler.deleteAccount("deleted-owner", [], [publicationId]);
      closed();
      expect((await answer).status).toBe(404);
    },
  );

  it.each([
    ["verify", 200],
    ["account", 200],
    ["code", 400],
    ["verify", 400],
    ["account", 409],
  ])("asks for another try when the relay's answer to %s (%i) is cut off", async (step, status) => {
    const signIn = await waitingAt("body", "fails", { step, status });
    signIn.finish();
    const answer = await signIn.answer;
    expect(answer.status).toBe(503);
    expect(answer.headers.get("set-cookie")).toBeNull();
  });

  it.each([401, 403, 404])("still refuses when a %i is cut off", async (status) => {
    const signIn = await waitingAt("body", "fails", { status });
    signIn.finish();
    expect((await signIn.answer).status).toBe(404);
  });

  it.each([
    ["renewal", "fails"],
    ["answer", "fails"],
    ["body", "fails"],
  ] as const)("asks for another try when time runs out at the %s", async (point, late) => {
    const signIn = await waitingAt(point, late);
    await signIn.outOfTime();
    signIn.finish();
    expect((await signIn.answer).status).toBe(503);
  });
});

it("gives a link that was refused the same answer as one that never existed", async () => {
  const answerOf = async (response: Response) => ({
    status: response.status,
    headers: [...response.headers],
    body: await response.text(),
  });
  for (const failing of [false, true]) {
    const f = signInFixture();
    f.onRenewal(async () => ({ ok: false, status: 404 }));
    if (failing) f.breakRelay();
    const refused = await answerOf(await f.signIn({ step: "code", email: ada.email }));
    const madeUp = await answerOf(
      await f.signIn({ step: "code", email: ada.email }, { cookie: null }),
    );
    expect(refused.status).toBe(404);
    expect(refused).toEqual(madeUp);
  }
  const f = signInFixture();
  f.onSignIn(async () => Response.json({ ok: false }, { status: 404 }));
  const unknownApp = await answerOf(await f.signIn({ step: "code", email: ada.email }));
  expect(unknownApp).toEqual(
    await answerOf(await f.signIn({ step: "code", email: ada.email }, { cookie: null })),
  );
});

it("refuses a sign-in that lacks something even when the link can't be renewed", async () => {
  const renewal = async () => ({ ok: false, status: 503 }) as const;
  const f = signInFixture(),
    keyless = signInFixture("");
  f.onRenewal(renewal);
  keyless.onRenewal(renewal);
  const code = { step: "code", email: ada.email };
  expect((await keyless.signIn(code)).status).toBe(404);
  expect((await f.signIn(code, { "x-dohc-share-web-client-ip": null })).status).toBe(404);
  expect((await f.signIn({ step: "account", expectedUserId: "" })).status).toBe(404);
  expect((await f.signIn(code)).status).toBe(503);
});

it("refuses a sign-in step from anywhere but the viewer, with any other shape, or without the visitor's address", async () => {
  const f = signInFixture();
  for (const [body, custom] of [
    [{ step: "code", email: ada.email }, { origin: "null" }],
    [{ step: "code", email: ada.email }, { origin: "https://evil.example" }],
    [{ step: "code", email: ada.email }, { "content-type": "text/plain" }],
    [{ step: "code", email: ada.email }, { cookie: "bad" }],
    [{ step: "code", email: ada.email }, { "x-dohc-share-web-client-ip": null }],
    [{ step: "code", email: ada.email, extra: 1 }, {}],
    [{ step: "verify", email: ada.email }, {}],
    [{ step: "session" }, {}],
    [{ step: "code", email: ada.email, discriminator: "short" }, {}],
    [{ step: "code", email: ada.email, workspaceId: "workspace" }, {}],
  ] as Array<[Record<string, unknown>, Record<string, string | null>]>)
    expect((await f.signIn(body, custom)).status).toBe(404);
  // Another host can't reach the step at all.
  const elsewhere = await f.handler.handle(
    f.request(
      "https://" + "z".repeat(48) + ".example.net/api/apps/sign-in",
      JSON.stringify({
        discriminator: "abcdefghijkl",
        publicationId,
        step: "code",
        email: ada.email,
      }),
      {
        origin: config.viewerOrigin,
        "content-type": "application/json",
        cookie: "viewer=session",
      },
    ),
  );
  expect(elsewhere.status).toBe(404);
  expect(f.calls).toHaveLength(0);
  // A share-web without the relay's exchange key can't sign anyone in.
  const keyless = signInFixture("");
  expect((await keyless.signIn({ step: "code", email: ada.email })).status).toBe(404);
  expect(keyless.calls).toHaveLength(0);
});

it("binds the visitor's sign-in to their launch, and sends it only with the app's backend calls", async () => {
  const f = signInFixture();
  const issued = await f.issue(`viewer=session; ${userCookie}`);
  expect(issued.status).toBe(200);
  expect(issued.headers.get("set-cookie")).toBeNull();
  expect(f.calls.map((call) => [call.step, sentToRelay(call)])).toEqual([
    [
      "session",
      { origin: config.viewerOrigin, key: exchangeKey, address: "unknown", session: userToken },
    ],
  ]);
  const handoff = await issued.json();
  const page = await f.redeem(handoff);
  const html = await page.text();
  const share = `${config.viewerOrigin}/s/abcdefghijkl?app=${publicationId}`;
  expect(html).toContain(`appUser:()=>({user:${JSON.stringify(ada)}})`);
  // The page's script holds the address with `&` escaped, as for any JSON inside HTML.
  expect(html).toContain(`location.assign("${share}\\u0026sign-in")`);
  expect(html).toContain(`location.assign("${share}\\u0026sign-out")`);
  expect(html).not.toContain(userToken);

  const app = await launch(f, `viewer=session; ${userCookie}`);
  const before = f.requests.length;
  const invoke = await f.handler.handle(
    f.request(
      app.origin + "/backend",
      JSON.stringify({
        id: "mine",
        op: "backend.invoke",
        operation: "mine",
        idempotencyKey: "attempt-1",
        input: {},
      }),
      {
        origin: app.origin,
        cookie: app.cookie,
        "x-dohc-app-proof": app.proof,
        "content-type": "application/json",
      },
    ),
  );
  expect(invoke.status).toBe(200);
  const backend = f.requests.slice(before).filter((r) => r.url.endsWith("/backend/invoke"));
  expect(backend.map(sentToRelay)).toEqual([
    { origin: config.viewerOrigin, key: exchangeKey, address: null, session: userToken },
  ]);
  // The app's own files and the launch's other relay reads never carry the session.
  const others = f.requests.filter(
    (r) => !r.url.endsWith("/backend/invoke") && !r.url.endsWith("/sign-in/session"),
  );
  expect(others.length).toBeGreaterThan(0);
  for (const r of others) expect(r.headers.get("x-dohc-app-user-session")).toBeNull();
});

it("leaves the link's sign-in alone for an app that doesn't sign visitors in, and offers it none", async () => {
  const f = signInFixture();
  f.plainApp();
  const issued = await f.issue(`viewer=session; ${userCookie}`);
  expect(issued.status).toBe(200);
  expect(issued.headers.get("set-cookie")).toBeNull();
  expect(f.calls).toEqual([]);
  const app = await launch(f, `viewer=session; ${userCookie}`);
  expect(app.html).not.toContain("appUser:()=>");
  expect(app.html).not.toContain('sign-in")');
  const invoke = await f.handler.handle(
    f.request(
      app.origin + "/backend",
      JSON.stringify({
        id: "mine",
        op: "backend.invoke",
        operation: "mine",
        idempotencyKey: "attempt-1",
        input: {},
      }),
      {
        origin: app.origin,
        cookie: app.cookie,
        "x-dohc-app-proof": app.proof,
        "content-type": "application/json",
      },
    ),
  );
  expect(await invoke.json()).toEqual({
    code: "sign_in_required",
    message: "Sign in to use this.",
  });
  expect(f.requests.at(-1)!.headers.get("x-dohc-app-user-session")).toBeNull();
  expect(f.calls).toEqual([]);
});

it("launches signed out when the visitor's sign-in ended, and the app hears that it needs one", async () => {
  const f = signInFixture();
  f.endSession();
  const issued = await f.issue(`viewer=session; ${userCookie}`);
  expect(issued.status).toBe(200);
  expect(issued.headers.get("set-cookie")).toBe(
    "__Host-dohc-app-user-abcdefghijkl=; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=0",
  );
  const app = await launch(f, `viewer=session; ${userCookie}`);
  expect(app.html).toContain("appUser:()=>({user:null})");
  const invoke = await f.handler.handle(
    f.request(
      app.origin + "/backend",
      JSON.stringify({
        id: "mine",
        op: "backend.invoke",
        operation: "mine",
        idempotencyKey: "attempt-1",
        input: {},
      }),
      {
        origin: app.origin,
        cookie: app.cookie,
        "x-dohc-app-proof": app.proof,
        "content-type": "application/json",
      },
    ),
  );
  expect(invoke.status).toBe(200);
  expect(invoke.headers.get("x-dohc-app-refusal")).toBe("1");
  expect(await invoke.json()).toEqual({
    code: "sign_in_required",
    message: "Sign in to use this.",
  });
  expect(f.requests.at(-1)!.headers.get("x-dohc-app-user-session")).toBeNull();

  // Without the cookie, the launch asks the relay nothing about a sign-in.
  const calls = f.calls.length;
  expect((await launch(f)).html).toContain("appUser:()=>({user:null})");
  expect(f.calls).toHaveLength(calls);
  // A relay that can't answer fails the launch, as any link launch fails, rather than opening the app signed out.
  f.breakRelay();
  const failed = await f.issue(`viewer=session; ${userCookie}`);
  expect(failed.status).toBe(404);
  expect(failed.headers.get("set-cookie")).toBeNull();
});

it("keeps the visitor's sign-in while the link is busy, and says it is busy", async () => {
  const f = signInFixture();
  f.busyRelay();
  const launched = await f.issue(`viewer=session; ${userCookie}`);
  expect(launched.status).toBe(429);
  expect(launched.headers.get("set-cookie")).toBeNull();
  const signedOut = await f.signIn(
    { step: "sign-out" },
    { cookie: `viewer=session; ${userCookie}` },
  );
  expect(signedOut.status).toBe(429);
  expect(signedOut.headers.get("set-cookie")).toBeNull();
  expect((await f.signIn({ step: "code", email: ada.email })).status).toBe(429);
  expect(
    (await f.signIn({ step: "verify", email: ada.email, code: "123456" })).headers.get(
      "set-cookie",
    ),
  ).toBeNull();
});

it("signs a signed-in visitor into a link app in one click and refuses missing or mismatched account cookies", async () => {
  const f = signInFixture();
  const acctCookie = `${getCookies({ baseURL: config.viewerOrigin }).sessionToken.name}=acct-session`;
  // Without a dohc account cookie, share-web refuses with 409 without hitting the relay.
  const noCookie = await f.signIn({ step: "account", expectedUserId: "user-ada" });
  expect(noCookie.status).toBe(409);
  expect(await noCookie.json()).toMatchObject({ code: "APP_SIGN_IN_ACCOUNT_CHANGED" });
  expect(f.calls).toHaveLength(0);

  // With the dohc account cookie and matching expectedUserId, share-web forwards only the account cookie and sets the app session cookie.
  const ok = await f.signIn(
    { step: "account", expectedUserId: "user-ada" },
    { cookie: `viewer=session; ${acctCookie}` },
  );
  expect(ok.status).toBe(200);
  expect(ok.headers.get("set-cookie")).toBe(
    `${userCookie}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=3600`,
  );
  expect(await ok.json()).toEqual({ email: ada.email });
  expect(f.calls).toHaveLength(1);
  expect(f.calls[0]!.step).toBe("account");
  expect(f.calls[0]!.headers.get("cookie")).toBe(acctCookie);
  expect(JSON.parse(f.calls[0]!.body)).toEqual({ expectedUserId: "user-ada" });

  // Mismatched expectedUserId returns 409 without setting the cookie.
  const changed = await f.signIn(
    { step: "account", expectedUserId: "user-other" },
    { cookie: `viewer=session; ${acctCookie}` },
  );
  expect(changed.status).toBe(409);
  expect(changed.headers.get("set-cookie")).toBeNull();

  // Non-string step arrays cannot bypass step validation via String() coercion.
  const coerced = await f.signIn(
    { step: ["account"], expectedUserId: "user-ada" },
    { cookie: `viewer=session; ${acctCookie}` },
  );
  expect(coerced.status).toBe(404);
});
