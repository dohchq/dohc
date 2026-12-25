import { createHash } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { withConnectRetry } from "@dohc/service-http";
import { getCookies } from "better-auth/cookies";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAppLaunchHandler } from "./appLaunch";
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

const attachment = {
  fileId: "attachment-000001",
  name: "photo.png",
  contentType: "image/png",
  byteLength: 1_000,
  sha256: "b".repeat(64),
};

/** The calls the relay is still holding, and all it was ever sent. */
const waiting = new Set<ServerResponse>();
let arrived = 0;
let silent = true;
let relayUrl: string;
const relay = createServer((incoming, response) => {
  arrived++;
  if (incoming.url === "/sync/link-exchange") {
    response.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        ok: true,
        grantId: "grant",
        capabilityToken: "c".repeat(43),
        capabilityExpiresAtMs: Date.now() + 2_700_000,
      }),
    );
    return;
  }
  waiting.add(response);
  response.on("close", () => waiting.delete(response));
  if (incoming.url!.endsWith("/file"))
    // Half the file, and then nothing.
    response
      .writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": attachment.byteLength,
        "x-dohc-app-file": encodeURIComponent(JSON.stringify(attachment)),
      })
      .write(Buffer.alloc(attachment.byteLength / 2));
  if (silent || incoming.url!.endsWith("/file")) return;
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
      timeoutMs: 5_000,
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
  useDeadlineClock();
  const first = open();
  await settled(() => arrived === 1);
  expect(arrived).toBe(1);
  await cleanUpMemory();
  await vi.advanceTimersByTimeAsync(5_000);
  expect((await first).ok).toBe(false);
  await settled(() => waiting.size === 0);
  expect(waiting.size).toBe(0);

  silent = false;
  await open();
  expect(arrived).toBe(2);
});

it("opens a link without its file list when the list takes over a second", async () => {
  const web = createShareWebApplication({
    relayUrl,
    publicRelayUrl: "https://relay.example.test",
    publicHosts: new Set([new URL(origin).host]),
    fetchRelay,
  });
  useDeadlineClock();
  let answered = false;
  const opened = web
    .handle(
      new Request(`${origin}/api/exchange`, {
        method: "POST",
        body: JSON.stringify({ secret: "s".repeat(43) }),
        headers: {
          host: new URL(origin).host,
          "content-type": "application/json",
          "x-dohc-link-files": "1",
        },
      }),
    )
    .finally(() => (answered = true));
  await settled(() => waiting.size === 1);
  expect(waiting.size).toBe(1);
  await cleanUpMemory();
  await vi.advanceTimersByTimeAsync(900);
  expect(answered).toBe(false);
  await vi.advanceTimersByTimeAsync(100);
  await settled(() => answered);
  expect(answered).toBe(true);
  const response = await opened;
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true, session: expect.any(String) });
  await settled(() => waiting.size === 0);
  expect(waiting.size).toBe(0);
});

/** Launches an app and answers how its page calls the server. */
async function openApp() {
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
  });
  const post = (url: string, body: string, headers: Record<string, string>) =>
    handler.handle(
      new Request(url, { method: "POST", body, headers: { host: new URL(url).host, ...headers } }),
    );
  silent = false;
  const issued = await post(
    `${origin}/api/apps/launch`,
    JSON.stringify({ publicationId, discriminator: "abcdefghijkl" }),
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
    "content-type": "application/json",
    "x-dohc-app-proof": /const proof="([A-Za-z0-9_-]{43})"/.exec(await page.text())![1]!,
  };
  let call = 0;
  return {
    invoke() {
      const id = `call-${++call}`;
      const body = { id, op: "backend.invoke", operation: "add", idempotencyKey: id, input: {} };
      return post(`${app.origin}/backend`, JSON.stringify(body), app);
    },
    readFile() {
      const { fileId } = attachment;
      const body = {
        id: `call-${++call}`,
        op: "backend.file",
        fileId,
        operation: "see",
        input: {},
      };
      return post(`${app.origin}/file`, JSON.stringify(body), app);
    },
  };
}

describe("an opened app", () => {
  it("ends a file read that stalls partway and frees its place", async () => {
    const app = await openApp();
    useDeadlineClock();
    const files = await Promise.all(Array.from({ length: 16 }, app.readFile));
    // The first half arrives, which starts each read's last deadline.
    const readers = files.map((answer) => {
      expect(answer.status).toBe(200);
      return answer.body!.getReader();
    });
    for (const half of await Promise.all(readers.map((reader) => reader.read())))
      expect(half.value).toHaveLength(attachment.byteLength / 2);
    const rests = readers.map((reader) =>
      reader.read().then(
        () => "more",
        () => "cut off",
      ),
    );
    expect((await app.invoke()).status).toBe(429);
    await cleanUpMemory();
    await vi.advanceTimersByTimeAsync(30_000);
    await settled(() => waiting.size === 0);
    expect(waiting.size).toBe(0);
    expect(new Set(await Promise.all(rests))).toEqual(new Set(["cut off"]));
    expect((await app.invoke()).status).toBe(200);
  });
});

/** Only the deadlines run on this clock. The connection to the relay keeps real time. */
function useDeadlineClock() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
}

/** Waits in real time, up to ten seconds, while the deadline clock stands still. */
async function settled(done: () => boolean) {
  const until = performance.now() + 10_000;
  while (!done() && performance.now() < until)
    await new Promise((resolve) => setImmediate(resolve));
}
