import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createAppLaunchHandler, type AppNamedBrowserMaterial } from "./appLaunch";
import { createPhoneAppMaterialResolver } from "./namedAppMaterial";

const config = { viewerOrigin: "https://viewer.example.com", appDomain: "example.net" };
const relayUrl = "https://relay.example.org";
const publicationId = "a".repeat(64),
  workspaceId = "workspace-1",
  grant = "G".repeat(43),
  launchId = "L".repeat(43),
  exchangeKey = "x".repeat(32);
const bytes = Buffer.from("document.getElementById('root').textContent='Trip app';");
const file = {
  path: "bundle.js",
  sha256: createHash("sha256").update(bytes).digest("hex"),
  byteLength: bytes.length,
  contentType: "text/javascript; charset=utf-8",
};

function fixture() {
  let now = 1_000;
  const relayed: Request[] = [],
    redeemed: unknown[] = [],
    // Each phone launch's launch-ID hash, in the order the launches were redeemed.
    launches: string[] = [];
  // The relay behind a phone launch's material: it answers until the launch is ended there.
  const material = (
    userId: string,
    phone = true,
  ): Extract<AppNamedBrowserMaterial, { ok: true }> => {
    const launchHash = String(launches.length).padStart(64, "0");
    if (phone) launches.push(launchHash);
    return {
      ok: true,
      kind: "named",
      userId,
      admissionKey: `phone-${userId}`,
      setCookie: null,
      ...(phone ? { phone: { launchHash } } : {}),
      fetchRelay: async (request) => {
        relayed.push(request);
        // Like the relay for an app that requests nothing in the workspace: it has no backend.
        if (new URL(request.url).pathname.includes("/backend/"))
          return new Response(null, { status: 404 });
        if (new URL(request.url).pathname.includes("/blobs/"))
          return new Response(bytes, { headers: { "content-type": file.contentType } });
        return Response.json({ publicationId, authorityRevision: 1, files: [file] });
      },
    };
  };
  const handler = createAppLaunchHandler({
    config,
    relayUrl,
    nowMs: () => now,
    fetchRelay: async () => {
      throw Error("A phone launch must use its bound transport.");
    },
    resolveMaterial: async () => {
      throw Error("A phone launch must not resolve a link session.");
    },
    resolveNamedMaterial: async (_workspace, _publication, cookie) =>
      cookie === "account=owner" ? material("browser-owner", false) : { ok: false, status: 401 },
    redeemPhoneGrant: async (workspace, publication, value, launchHost) => {
      redeemed.push({ workspace, publication, value, launchHost });
      return value === grant ? material("ana") : { ok: false, status: 404 };
    },
  });
  const post = (url: string, body: string, headers: Record<string, string>) =>
    handler.handle(
      new Request(url, { method: "POST", body, headers: { host: new URL(url).host, ...headers } }),
    );
  const issue = (headers: Record<string, string> = {}, value = grant) =>
    post(
      `${config.viewerOrigin}/api/apps/phone-launch`,
      JSON.stringify({ grant: value, workspaceId, publicationId }),
      { "content-type": "application/json", ...headers },
    );
  const bootstrap = (action: string, handoff: string, headers: Record<string, string> = {}) =>
    post(action, new URLSearchParams({ handoff }).toString(), {
      "content-type": "application/x-www-form-urlencoded",
      ...headers,
    });
  const open = async () => {
    const issued = await issue();
    expect(issued.status).toBe(200);
    const { action, handoff } = (await issued.json()) as { action: string; handoff: string };
    // The phone's native code sends no Origin.
    const page = await bootstrap(action, handoff);
    expect(page.status).toBe(200);
    const html = await page.text(),
      origin = new URL(action).origin;
    const proof = /const proof="([A-Za-z0-9_-]{43})"/.exec(html)![1]!;
    const cookie = page.headers.get("set-cookie")!.split(";")[0]!;
    const call = (path: string) =>
      post(origin + path, "", { origin, cookie, "x-dohc-app-proof": proof });
    const backend = (body: unknown) =>
      post(origin + "/backend", JSON.stringify(body), {
        origin,
        cookie,
        "x-dohc-app-proof": proof,
        "content-type": "application/json",
      });
    return { action, html, call, backend };
  };
  return {
    handler,
    issue,
    bootstrap,
    open,
    relayed,
    redeemed,
    launches,
    tick: (ms: number) => (now += ms),
  };
}

it("opens a phone launch from its grant alone, bound to the host it was redeemed for", async () => {
  const f = fixture();
  const app = await f.open();
  expect(f.redeemed).toEqual([
    {
      workspace: workspaceId,
      publication: publicationId,
      value: grant,
      launchHost: new URL(app.action).host,
    },
  ]);
  expect(app.html).not.toContain(grant);
  expect((await app.call("/document")).status).toBe(200);
  expect((await app.call("/status")).status).toBe(204);
  // A page can't spend a phone's grant: it always sends an Origin.
  for (const origin of [config.viewerOrigin, "null"])
    expect((await f.issue({ origin })).status, origin).toBe(404);
  expect((await f.issue({}, "H".repeat(43))).status).toBe(404);
});

it("keeps a browser launch's bootstrap to the viewer's Origin", async () => {
  const f = fixture();
  const issued = await f.handler.handle(
    new Request(`${config.viewerOrigin}/api/apps/launch`, {
      method: "POST",
      body: JSON.stringify({ workspaceId, publicationId }),
      headers: {
        host: new URL(config.viewerOrigin).host,
        origin: config.viewerOrigin,
        cookie: "account=owner",
        "content-type": "application/json",
      },
    }),
  );
  expect(issued.status).toBe(200);
  const { action, handoff } = (await issued.json()) as { action: string; handoff: string };
  expect((await f.bootstrap(action, handoff)).status).toBe(404);
  const page = await f.bootstrap(action, handoff, { origin: config.viewerOrigin });
  expect(page.status).toBe(200);
  // Only the phone opens a table for the app, or opens it again when its session ends.
  const html = await page.text();
  expect(html).not.toContain("{openCollection:");
  expect(html).not.toContain("'/ended'");
  expect(html).not.toContain("'/shown'");
});

it("tells the phone its app is on screen once the app's own document loads, and never of one that didn't", async () => {
  const { html } = await fixture().open();
  const [, script] = /<script>(.*)<\/script>/s.exec(html)!;
  const launch = async (status: number) => {
    const assign = vi.fn();
    let now = 0;
    const heard = new Map<string, (event: unknown) => void>();
    const timers: (readonly [() => void, number])[] = [];
    let frames: (() => void)[] = [];
    const answered = Promise.withResolvers<Response>();
    const frame = Object.assign(new EventTarget(), {
      style: {},
      contentWindow: { postMessage: () => undefined },
      remove: () => undefined,
    });
    const append = vi.fn();
    const body = { dataset: { state: "opening" }, append };
    const page = {
      document: { createElement: () => frame, getElementById: () => ({}), body },
      location: { assign },
      history: { replaceState: () => undefined },
      addEventListener: (type: string, listener: (event: unknown) => void) =>
        heard.set(type, listener),
      fetch: () => answered.promise,
      setTimeout: (run: () => void, ms: number) => timers.push([run, ms]),
      Date: { now: () => now },
      requestAnimationFrame: (run: () => void) => frames.push(run),
      clearTimeout: () => undefined,
    };
    new Function(...Object.keys(page), script!)(...Object.values(page));
    await new Promise(setImmediate);
    expect(assign, "the bootstrap alone").not.toHaveBeenCalled();
    answered.resolve(new Response("<p>Trip app</p>", { status }));
    await vi.waitFor(() => expect(body.dataset.state).toBe(status === 200 ? "running" : "stopped"));
    return {
      assign,
      append,
      load(afterMs = 40) {
        now += afterMs;
        frame.dispatchEvent(new Event("load"));
      },
      draw() {
        const due = frames;
        frames = [];
        for (const run of due) run();
      },
      fails: () =>
        heard.get("message")!({ source: frame.contentWindow, data: { kind: "dohc-app-error" } }),
      wait: (ms: number) => void (now += ms),
      settle: () => timers.filter(([, ms]) => ms === 150).forEach(([run]) => run()),
    };
  };
  const shown = await launch(200);
  expect(shown.assign, "its document isn't in yet").not.toHaveBeenCalled();
  shown.load();
  shown.load();
  shown.settle();
  shown.draw();
  shown.settle();
  expect(shown.assign, "its first frame isn't out yet").not.toHaveBeenCalled();
  shown.draw();
  shown.settle();
  expect(shown.assign.mock.calls).toEqual([["/shown"]]);
  const threw = await launch(200);
  threw.load();
  threw.draw();
  threw.draw();
  threw.fails();
  threw.settle();
  expect(threw.assign, "its first render threw").not.toHaveBeenCalled();
  const slow = await launch(200);
  slow.load(3_000);
  slow.draw();
  slow.draw();
  slow.settle();
  expect(slow.assign, "in use by the time it loaded").not.toHaveBeenCalled();
  // Loaded in time, then drawn too late.
  for (const [drawnAfterMs, calls] of [
    [179, 1],
    [180, 0],
  ] as const) {
    const late = await launch(200);
    late.load(2_820);
    late.draw();
    late.draw();
    late.wait(drawnAfterMs);
    late.settle();
    expect(late.assign, String(drawnAfterMs)).toHaveBeenCalledTimes(calls);
  }
  for (const status of [409, 410, 500]) {
    const failed = await launch(status);
    expect(failed.append, String(status)).not.toHaveBeenCalled();
    expect(failed.assign, String(status)).not.toHaveBeenCalledWith("/shown");
  }
});

it("holds only the relay's launch ID for a phone, never the phone's sign-in", async () => {
  const sent: Request[] = [];
  const resolve = createPhoneAppMaterialResolver({
    relayUrl,
    publicOrigin: config.viewerOrigin,
    exchangeKey,
    fetchRelay: async (request) => {
      sent.push(request);
      return new URL(request.url).pathname.endsWith("/redeem")
        ? Response.json({ launchId, userId: "ana", authorityRevision: 1 })
        : new Response(null, { status: 204 });
    },
  });
  const launchHost = `${"c".repeat(48)}.example.net`;
  const material = await resolve(
    workspaceId,
    publicationId,
    grant,
    launchHost,
    AbortSignal.timeout(1000),
  );
  if (!material.ok) throw Error("The grant was refused.");
  const redeem = sent[0]!;
  expect(new URL(redeem.url).pathname).toBe(
    `/sync/${workspaceId}/app-publications/${publicationId}/backend/redeem`,
  );
  expect(await redeem.json()).toEqual({ grant, launchHost });
  // The relay names the launches it ends by this hash.
  expect(material.phone).toEqual({
    launchHash: createHash("sha256").update(launchId).digest("hex"),
  });
  const again = await resolve(
    workspaceId,
    publicationId,
    grant,
    launchHost,
    AbortSignal.timeout(1000),
  );
  // Every launch for one person shares one rate limit.
  expect(again.ok && again.admissionKey).toBe(material.admissionKey);
  await material.fetchRelay(new Request(`${relayUrl}/sync/link/app-publications/${publicationId}`));
  const descriptor = sent.at(-1)!;
  expect(new URL(descriptor.url).pathname).toBe(
    `/sync/${workspaceId}/app-publications/${publicationId}/backend/descriptor`,
  );
  expect(descriptor.headers.get("x-dohc-app-launch")).toBe(launchId);
  expect(descriptor.headers.get("x-dohc-relay-exchange-key")).toBe(exchangeKey);
  for (const request of sent) {
    expect(request.headers.has("cookie")).toBe(false);
    expect(request.headers.has("authorization")).toBe(false);
  }
  // A phone launch has no share summary to read.
  const count = sent.length;
  const summary = await material.fetchRelay(
    new Request(`${relayUrl}/sync/link/app-publications/${publicationId}/summary`),
  );
  expect(summary.status).toBe(404);
  expect(sent).toHaveLength(count);
});
