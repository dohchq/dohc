import { expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { createAppLaunchHandler } from "./appLaunch";
import { parse } from "tldts";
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
it.each(["vercel.app", "github.io"])(
  "launches and serves apps under private suffix %s",
  async (appDomain) => {
    const f = fixture(undefined, appDomain),
      app = await launch(f),
      host = new URL(app.origin).hostname;
    expect(host).toMatch(new RegExp("^[a-f0-9]{48}\\." + appDomain.replaceAll(".", "\\.") + "$"));
    expect(parse(host, { allowPrivateDomains: true }).domain).toBe(host);
    expect(f.handler.matches(f.request(app.origin + "/document", ""))).toBe(true);
    for (const invalidHost of [
      "a".repeat(47) + "." + appDomain,
      "nested." + host,
      host + ".example.org",
    ]) {
      expect(f.handler.matches(f.request("https://" + invalidHost + "/document", ""))).toBe(false);
    }
    const response = await app.read();
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("App loaded");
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
it("accepts a valid one-use handoff from the viewer no-referrer form origin", async () => {
  const f = fixture(),
    handoff = await (await f.issue()).json();
  const redeem = () =>
    f.handler.handle(
      f.request(handoff.action, new URLSearchParams({ handoff: handoff.handoff }).toString(), {
        origin: "null",
        "content-type": "application/x-www-form-urlencoded",
      }),
    );
  expect((await redeem()).status).toBe(200);
  expect((await redeem()).status).toBe(404);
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
it("gzips the document only for a browser that accepts gzip, after the same checks", async () => {
  const { gunzipSync } = await import("node:zlib");
  const plain = await (await launch(fixture())).read();
  expect(plain.headers.get("content-encoding")).toBeNull();
  expect(plain.headers.get("vary")).toBe("Accept-Encoding");
  const text = await plain.text();
  expect(text).toContain("App loaded");
  const refused = await (
    await launch(fixture())
  ).read("/document", {
    "accept-encoding": "br, gzip;q=0",
  });
  expect(refused.headers.get("content-encoding")).toBeNull();
  expect(await refused.text()).toBe(text);
  const zipped = await (
    await launch(fixture())
  ).read("/document", {
    "accept-encoding": "gzip, deflate, br, zstd",
  });
  expect(zipped.status).toBe(200);
  expect(zipped.headers.get("content-encoding")).toBe("gzip");
  expect(zipped.headers.get("vary")).toBe("Accept-Encoding");
  expect(zipped.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(zipped.headers.get("cache-control")).toBe("private, no-store");
  expect(gunzipSync(Buffer.from(await zipped.arrayBuffer())).toString("utf8")).toBe(text);
  const revoked = fixture(),
    app = await launch(revoked);
  revoked.revoke();
  expect((await app.read("/document", { "accept-encoding": "gzip" })).status).toBe(404);
});
it("refuses a document whose publication is revoked before its compression finishes", async () => {
  const f = fixture(),
    app = await launch(f);
  // The compression callback runs after every microtask, so a relay check started beside it has
  // already asked the relay by then. The owner revokes the link as compression finishes.
  const before = f.requests.length;
  let relayCallsWhileCompressing: number | undefined;
  zlibHook.beforeGzipDone = async () => {
    relayCallsWhileCompressing = f.requests.length - before;
    f.revoke();
  };
  try {
    expect((await app.read("/document", { "accept-encoding": "gzip" })).status).toBe(404);
    expect(relayCallsWhileCompressing).toBe(0);
  } finally {
    zlibHook.beforeGzipDone = undefined;
  }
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

it("serves staged bytes once with fresh authority and one blob charge", async () => {
  const f = fixture(),
    app = await launch(f);
  expect((await app.read()).status).toBe(200);
  expect((await app.read()).status).toBe(404);
  expect(
    f.requests.filter((request) => new URL(request.url).pathname.includes("/blobs/")),
  ).toHaveLength(1);
});
it("evicts oldest ready stage instead of letting idle clients monopolize capacity", async () => {
  const f = fixture(),
    first = await launch(f),
    second = await launch(f);
  const handoff = await (await f.issue()).json();
  expect((await f.redeem(handoff)).status).toBe(200);
  expect((await first.read()).status).toBe(404);
  expect((await second.read()).status).toBe(200);
});
it("keeps in-flight launch authorizations independent from status checks", async () => {
  let hold = async () => {};
  const f = fixture(() => hold()),
    app = await launch(f);
  let release!: () => void,
    admitted!: () => void,
    count = 0;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const allAdmitted = new Promise<void>((resolve) => {
    admitted = resolve;
  });
  hold = async () => {
    if (++count === 5) admitted();
    await barrier;
  };
  const issues = Array.from({ length: 4 }, () => f.issue()),
    status = app.read("/status");
  await allAdmitted;
  release();
  expect((await status).status).toBe(204);
  await Promise.all(issues);
});
it("keeps unverified transport failures opaque and permits a later authorized retry", async () => {
  let fail = false;
  const f = fixture(async () => {
      if (fail) throw Error("Relay unavailable");
    }),
    app = await launch(f);
  fail = true;
  expect((await app.read("/status")).status).toBe(404);
  fail = false;
  expect((await app.read("/status")).status).toBe(204);
  f.revoke();
  expect((await app.read("/status")).status).toBe(404);
});

it("retains staged bytes through transient authorization checks but only delivers once", async () => {
  let fail = false;
  const f = fixture(async () => {
      if (fail) throw Error("Temporary relay failure");
    }),
    app = await launch(f);
  fail = true;
  expect((await app.read()).status).toBe(404);
  fail = false;
  expect((await app.read()).status).toBe(200);
  expect((await app.read()).status).toBe(404);
  expect(
    f.requests.filter((request) => new URL(request.url).pathname.includes("/blobs/")),
  ).toHaveLength(1);
});
it("preserves staged bytes after invalid proof and expires abandoned stages", async () => {
  const f = fixture(),
    app = await launch(f);
  expect((await app.read("/document", { "x-dohc-app-proof": "Z".repeat(43) })).status).toBe(404);
  expect((await app.read()).status).toBe(200);
  const expired = await launch(f);
  f.advance(30000);
  expect((await expired.read()).status).toBe(404);
});
it("keeps collection rate exhaustion independent from document and status", async () => {
  const f = fixture(),
    app = await launch(f);
  const request = () =>
    f.handler.handle(
      f.request(
        app.origin + "/collection",
        JSON.stringify({ id: "list", op: "collection.list", limit: 1 }),
        {
          origin: app.origin,
          cookie: app.cookie,
          "x-dohc-app-proof": app.proof,
          "content-type": "application/json",
        },
      ),
    );
  const before = f.requests.length;
  for (let i = 0; i < 13; i++) await request();
  expect(f.requests.length - before).toBe(12);
  expect((await app.read("/status")).status).toBe(204);
  expect((await app.read()).status).toBe(200);
});
it("keeps full collection admission independent from document builds and status", async () => {
  let hold = async () => {};
  const f = fixture(() => hold()),
    apps = [await launch(f), await launch(f)];
  let release!: () => void,
    admitted!: () => void,
    count = 0;
  const barrier = new Promise<void>((resolve) => {
      release = resolve;
    }),
    ready = new Promise<void>((resolve) => {
      admitted = resolve;
    });
  hold = async () => {
    if (++count === 16) admitted();
    await barrier;
  };
  const request = (app: (typeof apps)[number]) =>
    f.handler.handle(
      f.request(
        app.origin + "/collection",
        JSON.stringify({ id: "list", op: "collection.list", limit: 1 }),
        {
          origin: app.origin,
          cookie: app.cookie,
          "x-dohc-app-proof": app.proof,
          "content-type": "application/json",
        },
      ),
    );
  const calls = Array.from({ length: 16 }, (_, i) => request(apps[i % 2]!));
  await ready;
  expect((await request(apps[0]!)).status).toBe(404);
  hold = async () => {};
  expect((await apps[1]!.read()).status).toBe(200);
  expect((await apps[0]!.read("/status")).status).toBe(204);
  const issued = await f.issue();
  expect(issued.status).toBe(200);
  expect((await f.redeem(await issued.json())).status).toBe(200);
  release();
  await Promise.all(calls);
});

it("keeps the app alive when viewer refresh races a status request and preserves its TTL", async () => {
  let intercept = () => {};
  const f = fixture(async () => intercept()),
    app = await launch(f);
  intercept = () => {
    f.refresh();
    intercept = () => {};
  };
  expect((await app.read("/status")).status).toBe(204);
  expect(f.requests.slice(-2).map((r) => r.headers.get("authorization"))).toEqual([
    "LinkCapability server-capability",
    "LinkCapability fresh-capability",
  ]);
  expect((await app.read()).status).toBe(200);
  f.advance(600000);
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

it("bounds backend workflow bursts without changing collection or status admission", async () => {
  const f = fixture(),
    app = await launch(f);
  const send = (path: string, body: unknown) =>
    f.handler.handle(
      f.request(app.origin + path, JSON.stringify(body), {
        origin: app.origin,
        cookie: app.cookie,
        "x-dohc-app-proof": app.proof,
        "content-type": "application/json",
      }),
    );
  for (let index = 0; index < 30; index++)
    expect(
      (
        await send("/backend", {
          id: "invoke",
          op: "backend.invoke",
          operation: "register",
          idempotencyKey: "attempt-" + index,
          input: {},
        })
      ).status,
    ).toBe(200);
  for (let index = 0; index < 12; index++)
    await send("/collection", { id: "list", op: "collection.list", limit: 1 });
  expect((await send("/collection", { id: "list", op: "collection.list", limit: 1 })).status).toBe(
    404,
  );
  expect(
    (
      await send("/backend", {
        id: "invoke",
        op: "backend.invoke",
        operation: "read",
        idempotencyKey: "attempt-13",
        input: {},
      })
    ).status,
  ).toBe(404);
  expect((await app.read("/status")).status).toBe(204);
});

it("gives file reads their own budget on the file route", async () => {
  const f = fixture(),
    app = await launch(f);
  expect(app.html).toContain("body.op==='backend.file'?'/file'");
  const send = (path: string, body: unknown) =>
    f.handler.handle(
      f.request(app.origin + path, JSON.stringify(body), {
        origin: app.origin,
        cookie: app.cookie,
        "x-dohc-app-proof": app.proof,
        "content-type": "application/json",
      }),
    );
  const read = (index: number) =>
    send("/file", {
      id: "read-" + index,
      op: "backend.file",
      fileId: "file_0123456789abcdef",
      operation: "photo",
      input: { index },
    });
  const relayed = () =>
    f.requests.filter((request) => new URL(request.url).pathname.endsWith("/backend/file")).length;
  for (let index = 0; index < 30; index++)
    await send("/backend", {
      id: "invoke",
      op: "backend.invoke",
      operation: "register",
      idempotencyKey: "attempt-" + index,
      input: {},
    });
  for (let index = 0; index < 120; index++) await read(index);
  expect(relayed()).toBe(120);
  expect((await read(120)).status).toBe(404);
  expect(relayed()).toBe(120);
  f.advance(250);
  await read(121);
  expect(relayed()).toBe(121);
});

it("authenticates refresh from its cookie, rebuilds current bytes, and rotates only the parent proof", async () => {
  const f = fixture(),
    app = await launch(f);
  expect((await app.read()).status).toBe(200);
  const refresh = (cookie = app.cookie, extra: Record<string, string> = {}) =>
    f.handler.handle(
      new Request(app.origin + "/bootstrap", {
        headers: { host: new URL(app.origin).host, cookie, ...extra },
      }),
    );
  for (const [cookie, extra] of [
    ["", {}],
    [app.cookie + "; " + app.cookie, {}],
    [app.cookie, { origin: "null" }],
    [app.cookie, { "sec-fetch-site": "cross-site" }],
  ] as [string, Record<string, string>][])
    expect((await refresh(cookie, extra)).status).toBe(404);
  const response = await refresh();
  expect(response.status).toBe(200);
  const html = await response.text(),
    proof = /const proof="([A-Za-z0-9_-]{43})"/.exec(html)![1]!;
  expect(proof).not.toBe(app.proof);
  expect(html).toContain("history.replaceState(null,'','/bootstrap')");
  expect((await app.read("/document")).status).toBe(404);
  const read = () => app.read("/document", { "x-dohc-app-proof": proof });
  expect((await read()).status).toBe(200);
  expect((await read()).status).toBe(404);
  expect(
    f.requests.filter((request) => new URL(request.url).pathname.includes("/blobs/")),
  ).toHaveLength(1);
  expect((await f.redeem(app.handoff)).status).toBe(404);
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

it("keeps revoked bootstrap cookies opaque when their local request budget is exhausted", async () => {
  const f = fixture(),
    app = await launch(f);
  f.revoke();
  for (let index = 0; index < 25; index++) {
    const response = await f.handler.handle(
      new Request(app.origin + "/bootstrap", {
        headers: { host: new URL(app.origin).host, cookie: app.cookie },
      }),
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ ok: false, error: "not found" });
  }
  const unknown = await f.handler.handle(
    new Request(app.origin + "/bootstrap", { headers: { host: new URL(app.origin).host } }),
  );
  expect(unknown.status).toBe(404);
  expect(await unknown.json()).toEqual({ ok: false, error: "not found" });
});

it("shows a reload of an ended session the stopped page, the same for every refusal", async () => {
  const reload = (f: ReturnType<typeof fixture>, origin: string, cookie = "") =>
    f.handler.handle(
      new Request(origin + "/bootstrap", {
        headers: { host: new URL(origin).host, cookie, "sec-fetch-mode": "navigate" },
      }),
    );
  const revoked = fixture(),
    narrowed = fixture(),
    expired = fixture(),
    live = fixture(),
    a = await launch(revoked),
    d = await launch(narrowed),
    b = await launch(expired),
    c = await launch(live);
  revoked.revoke();
  narrowed.narrow();
  expired.advance(600000);
  const responses = [
    await reload(revoked, a.origin, a.cookie),
    await reload(narrowed, d.origin, d.cookie),
    await reload(expired, b.origin, b.cookie),
    await reload(live, c.origin, "__Host-dohc-app=" + "Z".repeat(43)),
    await reload(live, c.origin),
    await reload(live, "https://" + "b".repeat(48) + ".example.net", c.cookie),
    await live.handler.handle(
      live.request(c.origin + "/bootstrap", "handoff=" + "Z".repeat(43), {
        origin: config.viewerOrigin,
        "content-type": "application/x-www-form-urlencoded",
        "sec-fetch-mode": "navigate",
      }),
    ),
  ];
  const page = await responses[0]!.text();
  for (const response of responses.slice(1)) {
    expect(Object.fromEntries(response.headers)).toEqual(Object.fromEntries(responses[0]!.headers));
    expect(await response.text()).toBe(page);
  }
  expect(responses.map((response) => response.status)).toEqual([404, 404, 404, 404, 404, 404, 404]);
  expect(responses[0]!.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(responses[0]!.headers.get("content-security-policy")).not.toContain("script");
  expect(page).toContain('<body data-state="stopped">');
  expect(page).toContain(
    '<p id="status" role="status">This app session ended. Reopen the share link.</p>',
  );
  for (const named of [
    "<script",
    publicationId,
    ...[a, b, c, d].map((app) => new URL(app.origin).hostname.split(".")[0]!),
  ])
    expect(page).not.toContain(named);
});

it("drops a publication's launch and staged document when its owner is deleted", async () => {
  const f = fixture(),
    app = await launch(f);
  f.handler.deleteAccount("deleted-owner", [], [publicationId]);
  expect((await app.read()).status).toBe(404);
  expect((await f.redeem(app.handoff)).status).toBe(404);
});
it("refuses an in-flight launch after its publication is deleted", async () => {
  let release!: () => void, entered!: () => void;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = fixture(async () => {
    entered();
    await hold;
  });
  const pending = f.issue();
  await waiting;
  f.handler.deleteAccount("deleted-owner", [], [publicationId]);
  release();
  expect((await pending).status).toBe(404);
});

it("shows opening and a stopped session as a centered dohc message in both themes", async () => {
  const { html } = await launch(fixture()),
    style = /<style>([^<]+)<\/style>/.exec(html)?.[1] ?? "";
  expect(html).toContain('<meta name="color-scheme" content="light dark">');
  expect(style).toContain(
    ":root{color-scheme:light dark;--bg:#faf9f5;--ink:#1c1b18;--muted:#55524a;--danger:#a43e2a}",
  );
  expect(style).toContain(
    "@media (prefers-color-scheme:dark){:root{--bg:#131211;--ink:#f6f4ee;--muted:#a9a599;--danger:#e08065}}",
  );
  expect(style).toContain('font:14px/1.5 system-ui,"Segoe UI",sans-serif');
  expect(style).toContain(
    "align-items:center;justify-content:center;gap:16px;padding:24px 16px;text-align:center",
  );
  expect(html).toMatch(
    /<body data-state="opening"><main id="message"><svg id="mark"[^>]* aria-hidden="true">.*<\/svg><p id="status" role="status">Opening app<\/p><\/main><script>/,
  );
  expect(style).toContain("#status{max-width:320px;margin:0;color:var(--muted);text-wrap:balance}");
  expect(style).toContain(
    "#mark{display:none;color:var(--danger)}[data-state=stopped] #mark{display:block}",
  );
  expect(html).toContain(
    "document.body.dataset.state='stopped';document.getElementById('status').textContent=\"This app session ended. Reopen the share link.\";",
  );
  expect(html).toContain(
    "document.body.dataset.state='running';document.getElementById('status').textContent='';",
  );
  // A hidden live region drops out of the accessibility tree and misses the session-ended announcement.
  expect(style).toContain(
    "[data-state=running] #message{position:absolute;width:1px;height:1px;min-height:0;padding:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap}",
  );
  expect(style).toContain("[data-state=running]{background:Canvas}");
  expect(style).not.toMatch(/#(message|status)\{display:none/);
  expect(html).not.toMatch(/style="|<link|@import|@font-face|url\(/);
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
it("sets dynamic iframe height, color-scheme sync, and single-flight bfcache-safe lifecycle", async () => {
  const { html } = await launch(fixture());
  expect(html).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">');
  expect(html).toContain(
    "frame.style='display:block;border:0;width:100%;height:100vh;height:100dvh'",
  );
  expect(html).toContain(
    "const s=e.data?.kind==='dohc-color-scheme'?e.data.scheme:null;if(frame.contentWindow&&e.source===frame.contentWindow&&(s==='light'||s==='dark'))frame.style.colorScheme=s;",
  );
  expect(html).toContain("if(stopped||polling)return;polling=true;clearTimeout(pollTimer);");
  expect(html).toContain("addEventListener('pagehide',e=>{if(!e.persisted){over=true;stop();}});");
  expect(html).toContain(
    "addEventListener('pageshow',e=>{if(e.persisted&&!stopped)void poll();});",
  );
});

it("caches immutable bundle blobs across launches, still checks descriptor, evicts on deleteAccount/withdrawal, enforces LRU cap, and sets document content-length", async () => {
  const pubA = "a".repeat(64),
    pubB = "b".repeat(64);
  const bytesA = Buffer.from("document.body.textContent='App A';");
  const bytesB = Buffer.from("document.body.textContent='App B';");
  const fileOf = (bytes: Buffer) => ({
    path: "bundle.js",
    sha256: createHash("sha256").update(bytes).digest("hex"),
    byteLength: bytes.length,
    contentType: "text/javascript; charset=utf-8",
  });
  const fileA = fileOf(bytesA),
    fileB = fileOf(bytesB);
  const active = new Set([pubA, pubB]);
  const requests: Request[] = [];
  // Fits one bundle (34 bytes) but not both (68 bytes).
  const handler = createAppLaunchHandler({
    config,
    relayUrl: "https://relay.example.org",
    nowMs: () => 1_000_000,
    maxBlobCacheBytes: bytesA.length + 4,
    resolveMaterial: async () => ({
      ok: true,
      capabilityToken: "cap",
      profileSecret: "prof",
      setCookie: null,
      currentCapability: async () => "cap",
    }),
    fetchRelay: async (request) => {
      requests.push(request);
      const pathname = new URL(request.url).pathname;
      const pubId = pathname.includes(pubA) ? pubA : pubB;
      if (!active.has(pubId)) return new Response(null, { status: 404 });
      if (pathname.endsWith("/backend/events")) return new Response(null, { status: 404 });
      const file = pubId === pubA ? fileA : fileB;
      const bytes = pubId === pubA ? bytesA : bytesB;
      if (pathname.endsWith(`/blobs/${file.sha256}`))
        return new Response(bytes, { headers: { "content-type": file.contentType } });
      return Response.json({ publicationId: pubId, authorityRevision: 1, files: [file] });
    },
  });
  const post = (url: string, body: string, headers: Record<string, string>) =>
    handler.handle(
      new Request(url, { method: "POST", body, headers: { host: new URL(url).host, ...headers } }),
    );
  const open = async (pubId: string, acceptEncoding?: string) => {
    const issued = await post(
      `${config.viewerOrigin}/api/apps/launch`,
      JSON.stringify({ discriminator: "abcdefghijkl", publicationId: pubId }),
      { origin: config.viewerOrigin, "content-type": "application/json", cookie: "viewer=session" },
    );
    if (issued.status !== 200) return { issued };
    const handoff = (await issued.json()) as { action: string; handoff: string };
    const redeemed = await post(
      handoff.action,
      new URLSearchParams({ handoff: handoff.handoff }).toString(),
      { origin: config.viewerOrigin, "content-type": "application/x-www-form-urlencoded" },
    );
    const html = await redeemed.text();
    const proof = /const proof="([A-Za-z0-9_-]{43})"/.exec(html)![1]!;
    const cookie = redeemed.headers.get("set-cookie")!.split(";")[0]!;
    const origin = new URL(handoff.action).origin;
    const doc = await post(`${origin}/document`, "", {
      origin,
      cookie,
      "x-dohc-app-proof": proof,
      ...(acceptEncoding ? { "accept-encoding": acceptEncoding } : {}),
    });
    return { issued, doc };
  };
  const blobCalls = (pubId: string) =>
    requests.filter((r) => {
      const p = new URL(r.url).pathname;
      return p.includes(pubId) && p.includes("/blobs/");
    }).length;
  const descriptorCalls = (pubId: string) =>
    requests.filter((r) => new URL(r.url).pathname === `/sync/link/app-publications/${pubId}`)
      .length;

  const firstA = await open(pubA);
  expect(firstA.doc!.status).toBe(200);
  const plainBytes = Buffer.from(await firstA.doc!.arrayBuffer());
  expect(firstA.doc!.headers.get("content-length")).toBe(String(plainBytes.byteLength));
  expect(blobCalls(pubA)).toBe(1);

  // Second launch of pubA reuses cached bundle (0 new blob fetches) while still checking descriptor.
  const descBeforeSecond = descriptorCalls(pubA);
  const secondA = await open(pubA, "gzip");
  expect(secondA.doc!.status).toBe(200);
  expect(secondA.doc!.headers.get("content-encoding")).toBe("gzip");
  const gzippedBytes = Buffer.from(await secondA.doc!.arrayBuffer());
  expect(secondA.doc!.headers.get("content-length")).toBe(String(gzippedBytes.byteLength));
  expect(blobCalls(pubA)).toBe(1);
  expect(descriptorCalls(pubA)).toBeGreaterThan(descBeforeSecond);

  // Revoking pubA is still enforced immediately via descriptor(), AND evicts cached bytes.
  active.delete(pubA);
  expect((await open(pubA)).issued.status).toBe(404);
  active.add(pubA);
  expect((await open(pubA)).doc!.status).toBe(200);
  expect(blobCalls(pubA)).toBe(2);

  // deleteAccount() evicts pubA's cached bundle bytes.
  handler.deleteAccount("owner", [], [pubA]);
  expect((await open(pubA)).doc!.status).toBe(200);
  expect(blobCalls(pubA)).toBe(3);

  // Launching pubB evicts pubA because maxBlobCacheBytes fits only one bundle.
  expect((await open(pubB)).doc!.status).toBe(200);
  expect(blobCalls(pubB)).toBe(1);
  expect((await open(pubA)).doc!.status).toBe(200);
  expect(blobCalls(pubA)).toBe(4);
});
