import { createHash } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { withConnectRetry } from "@dohc/service-http";
import { getCookies } from "better-auth/cookies";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAppLaunchHandler } from "./appLaunch";
import { createNamedAppMaterialResolver } from "./namedAppMaterial";
import { createShareWebApplication } from "./server";

// These calls use the real fetch, sent as main.ts sends it, to a relay that stops answering. Whether a call misses its
// deadline depends on when Node cleans up memory, so each test forces that while its calls wait.
setFlagsFromString("--expose-gc");
const collect = runInNewContext("gc") as () => void;
async function cleanUpMemory() {
  for (let round = 0; round < 5; round++) {
    await new Promise((resolve) => setImmediate(resolve));
    collect();
  }
}

const origin = "https://viewer.example.com",
  exchangeKey = "relay-deadline-test-exchange-key-32-characters",
  publicationId = "a".repeat(64),
  cookie = `${getCookies({ baseURL: origin }).sessionToken.name}=alice`,
  bytes = Buffer.from("document.body.textContent='App loaded';"),
  file = {
    path: "bundle.js",
    sha256: createHash("sha256").update(bytes).digest("hex"),
    byteLength: bytes.length,
    contentType: "text/javascript; charset=utf-8",
  };

/** The calls the relay is still holding, and all it was ever sent. */
const waiting = new Set<ServerResponse>();
let arrived = 0;
let silent = true;
let relayUrl: string;
const relay = createServer((incoming, response) => {
  arrived++;
  waiting.add(response);
  response.on("close", () => waiting.delete(response));
  if (silent) return;
  if (incoming.url!.endsWith("/invoke"))
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ result: {}, revision: 1, replayed: false }));
  else if (incoming.url!.includes("/blobs/"))
    response.writeHead(200, { "content-type": file.contentType }).end(bytes);
  else
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ publicationId, authorityRevision: 1, files: [file] }));
});
beforeEach(async () => {
  arrived = 0;
  silent = true;
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  relayUrl = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
});
afterEach(async () => {
  vi.useRealTimers();
  relay.closeAllConnections();
  await new Promise((resolve) => relay.close(resolve));
});
const fetchRelay = withConnectRetry(fetch, {
  retryRequestBody: (request) => !request.headers.has("x-dohc-app-meta"),
});

it("ends an ordinary call at its deadline and frees its place", async () => {
  const web = createShareWebApplication({
    relayUrl,
    publicRelayUrl: "https://relay.example.test",
    publicHosts: new Set([new URL(origin).host]),
    relayExchangeKey: exchangeKey,
    accountAuth: { upstreamUrl: "http://auth.invalid", publicOrigin: origin },
    namedBrowserSessionLimits: {
      maxPendingRequests: 1,
      maxRequestBytes: 1038,
      maxResponseBytes: 4152,
      timeoutMs: 1_500,
    },
    fetchRelay,
  });
  const open = () =>
    web.handle(
      new Request(`${origin}/api/live/named-session`, {
        method: "POST",
        body: JSON.stringify({ grantId: "grant" }),
        headers: {
          host: new URL(origin).host,
          origin,
          "content-type": "application/json",
          cookie,
        },
      }),
    );
  const first = open();
  await expect.poll(() => arrived).toBe(1);
  await cleanUpMemory();
  expect((await first).ok).toBe(false);
  await expect.poll(() => waiting.size, { timeout: 3_000 }).toBe(0);

  const second = open();
  await expect.poll(() => arrived, { timeout: 1_000 }).toBe(2);
  await second;
});

it.each(["link", "signed-in"] as const)(
  "ends an app's calls at their deadline and frees their places after a %s launch",
  async (kind) => {
    const handler = createAppLaunchHandler({
      config: { viewerOrigin: origin, appDomain: "example.net" },
      relayUrl,
      fetchRelay,
      resolveMaterial: async () => ({
        ok: true,
        capabilityToken: "capability",
        profileSecret: "profile",
        setCookie: null,
        currentCapability: async () => "capability",
      }),
      resolveNamedMaterial: createNamedAppMaterialResolver({
        relayUrl,
        publicOrigin: origin,
        exchangeKey,
        fetchRelay,
      }),
    });
    const post = (url: string, body: string, headers: Record<string, string>) =>
      handler.handle(
        new Request(url, {
          method: "POST",
          body,
          headers: { host: new URL(url).host, ...headers },
        }),
      );
    silent = false;
    const issued = await post(
      `${origin}/api/apps/launch`,
      JSON.stringify({
        publicationId,
        ...(kind === "link" ? { discriminator: "abcdefghijkl" } : { workspaceId: "workspace-1" }),
      }),
      { origin, "content-type": "application/json", cookie },
    );
    const { action, handoff } = await issued.json();
    const page = await post(action, new URLSearchParams({ handoff }).toString(), {
      origin,
      "content-type": "application/x-www-form-urlencoded",
    });
    expect(page.status).toBe(200);
    const app = {
      origin: new URL(action).origin,
      cookie: page.headers.get("set-cookie")!.split(";")[0]!,
      "x-dohc-app-proof": /const proof="([A-Za-z0-9_-]{43})"/.exec(await page.text())![1]!,
    };
    let attempt = 0;
    const invoke = () => {
      const id = `attempt-${++attempt}`;
      return post(
        `${app.origin}/backend`,
        JSON.stringify({
          id,
          op: "backend.invoke",
          operation: "register",
          idempotencyKey: id,
          input: {},
        }),
        { ...app, "content-type": "application/json" },
      );
    };
    expect((await invoke()).status).toBe(200);

    // Only the deadlines run on this clock. The connection to the relay keeps real time.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    silent = true;
    const before = arrived;
    // Every place there is, shared by everyone's apps.
    const calls = Array.from({ length: 16 }, invoke);
    await settled(() => arrived === before + 16);
    expect((await invoke()).status).toBe(429);
    await cleanUpMemory();
    await vi.advanceTimersByTimeAsync(15_000);
    await settled(() => waiting.size === 0);
    expect(waiting.size).toBe(0);
    for (const call of await Promise.all(calls)) expect(call.ok).toBe(false);

    silent = false;
    expect((await invoke()).status).toBe(200);
  },
);

/** Waits in real time, up to three seconds, while the test's own clock stands still. */
async function settled(done: () => boolean) {
  const until = performance.now() + 3_000;
  while (!done() && performance.now() < until)
    await new Promise((resolve) => setImmediate(resolve));
}
