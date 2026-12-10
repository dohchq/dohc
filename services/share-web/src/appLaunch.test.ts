import { expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { createAppLaunchHandler } from "./appLaunch";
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
function fixture(hold: () => Promise<void> = async () => {}, appDomain = config.appDomain) {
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
    resolveMaterial: async (_d, c) =>
      c === "viewer=session"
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
      if (u.pathname.endsWith("/backend/invoke")) {
        const body = await r.json();
        return body.authorityRevision === revision
          ? Response.json({ result: body.input, revision: 1, replayed: false })
          : new Response(null, { status: 404 });
      }
      if (u.pathname.endsWith("/blobs/" + file.sha256))
        return u.search === `?authorityRevision=${revision}`
          ? new Response(bytes, { headers: { "content-type": file.contentType } })
          : new Response(null, { status: 404 });
      return Response.json({ publicationId, authorityRevision: revision, files: [file] });
    },
  });
  const request = (url: string, body: string, headers: Record<string, string> = {}) =>
    new Request(url, { method: "POST", body, headers: { host: new URL(url).host, ...headers } });
  const issue = () =>
    handler.handle(
      request(
        config.viewerOrigin + "/api/apps/launch",
        JSON.stringify({ discriminator: "abcdefghijkl", publicationId }),
        {
          origin: config.viewerOrigin,
          "content-type": "application/json",
          cookie: "viewer=session",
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
  };
}
async function launch(f: ReturnType<typeof fixture>) {
  const issued = await f.issue();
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
  f.advance(600000);
  expect((await app.read()).status).toBe(404);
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
  f.advance(590000);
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
