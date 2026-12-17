import { createHash } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, request as requestHttp, type Server } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EXCHANGE_BUCKET_CAPACITY, shareWebRefusalBody } from "./server";

const PUBLIC_HOST = "share.example.test";
const MAX_REQUEST_BODY_BYTES = 16 * 1024;
const EXCHANGE_SECRET = Buffer.alloc(32, 11).toString("base64url");
const CAPABILITY_TOKEN = Buffer.alloc(32, 12).toString("base64url");
const RELAY_EXCHANGE_KEY = "share-web-discussion-integration-key";
// Waits for a response or exit that must happen, not for a deadline: a loaded
// gate host can take seconds to pass bytes between these processes.
const CHILD_RESPONSE_WAIT_MS = 10_000;
// Stays below share-web's default 10 s grace, so a forced exit inside it shows
// the 250 ms test grace applied.
const STOP_SHARE_WEB_DEADLINE_MS = 13_000;
// tsx compiles share-web on startup. A loaded run missed a 20 s bound, so this
// matches sync-relay's 45 s tsx startup bound. A test starts share-web and
// then waits up to 10 s per step, so each test gets 90 s.
const SHARE_WEB_START_TIMEOUT_MS = 45_000;
vi.setConfig({ testTimeout: 90_000 });
const SIGKILL_EXIT_TIMEOUT_MS = 1_000;
const CLEANUP_HOOK_TIMEOUT_MS = STOP_SHARE_WEB_DEADLINE_MS + SIGKILL_EXIT_TIMEOUT_MS + 2_000;
const VIEWER_HTML = "<!doctype html><title>share-web viewer fixture</title>";
const children = new Set<ChildProcessWithoutNullStreams>();
const relayServers = new Set<Server>();
const viewerAssetRoots = new Set<string>();

interface RunningShareWeb {
  child: ChildProcessWithoutNullStreams;
  port: number;
  stderr: () => string;
}

interface LinkSession {
  cookie: string;
  profileCookie: string;
  discriminator: string;
}

interface CapturedDiscussionRequest {
  authorization: string | undefined;
  body: Buffer;
  exchangeKey: string | undefined;
  profileSecret: string | undefined;
}

interface StreamingRequest {
  destroy: () => void;
  finishBody: () => void;
  response: Promise<RawSocketResult>;
}

type RawSocketResult =
  | { kind: "response"; raw: string; status: number | null }
  | { kind: "socket-close" }
  | { kind: "socket-error"; error: string };

afterEach(async () => {
  try {
    await Promise.all([...children].map(stopShareWeb));
  } finally {
    await Promise.all([...relayServers].map(stopRelay));
    await Promise.all(
      [...viewerAssetRoots].map((root) => rm(root, { recursive: true, force: true })),
    );
    viewerAssetRoots.clear();
  }
}, CLEANUP_HOOK_TIMEOUT_MS);

describe("share-web Node request adapter", () => {
  it.each([
    [
      "missing live profile",
      '{"version":1}',
      "Public Edit release requires configured link live limits",
    ],
  ])(
    "refuses the public Edit release at production startup: %s",
    async (_label, publicEditRelease, reason) => {
      await expect(
        startShareWeb({
          nodeEnv: "production",
          devMode: false,
          relayExchangeKey: "production-startup-test-exchange-key-at-least-32",
          publicEditRelease,
        }),
      ).rejects.toThrow(reason);
    },
  );

  it("keeps public Edit routes closed without a release marker", async () => {
    const server = await startShareWeb({ devMode: false });
    for (const path of ["/api/live/link-document", "/api/live/link-ticket"]) {
      const response = await sendHttpRequest(server.port, path, {
        method: "POST",
        headers: { host: PUBLIC_HOST },
      });
      expect(response.statusCode).toBe(404);
      await readResponse(response);
    }
  });

  it("refuses and closes a streaming request as soon as it crosses the body cap", async () => {
    const server = await startShareWeb();
    const upload = streamChunkedRequestWithoutEnd(
      server.port,
      Buffer.alloc(MAX_REQUEST_BODY_BYTES + 1, "x"),
    );

    try {
      const beforeEnd = await settleWithin(upload.response, CHILD_RESPONSE_WAIT_MS);
      if (beforeEnd.kind === "timeout") {
        upload.finishBody();
        const afterEnd = await settleWithin(upload.response, CHILD_RESPONSE_WAIT_MS);
        const afterEndResult =
          afterEnd.kind === "settled"
            ? `${afterEnd.value.kind}${
                afterEnd.value.kind === "response" ? ` status=${String(afterEnd.value.status)}` : ""
              }`
            : "timeout";
        throw new Error(
          `oversized upload received no response within ${String(CHILD_RESPONSE_WAIT_MS)} ms before request end; ` +
            `after sending end: ${afterEndResult}\n${server.stderr()}`,
        );
      }

      expect(beforeEnd.value).toMatchObject({ kind: "response", status: 404 });
      if (beforeEnd.value.kind !== "response") return;
      expect(beforeEnd.value.raw).toContain(shareWebRefusalBody);
      expect(beforeEnd.value.raw).toMatch(/\r\nx-robots-tag: noindex, nofollow, noarchive\r\n/iu);
      expect(beforeEnd.value.raw).toMatch(/\r\nconnection: close\r\n/iu);

      for (
        let exchangeNumber = 1;
        exchangeNumber <= EXCHANGE_BUCKET_CAPACITY;
        exchangeNumber += 1
      ) {
        const response = await sendExchange(server.port, "198.51.100.1");
        expect(response, `follow-up exchange ${exchangeNumber}`).toMatchObject({
          kind: "response",
          status: 200,
        });
      }
    } finally {
      upload.destroy();
    }
  });

  it("preserves both protected cookies and enforces the discussion transport cap", async () => {
    const discussions: CapturedDiscussionRequest[] = [];
    const relayUrl = await startDiscussionRelay(discussions);
    const server = await startShareWeb({
      relayExchangeKey: RELAY_EXCHANGE_KEY,
      relayUrl,
    });
    const session = await exchangeSession(server.port);
    const maximumBody = "🙂".repeat(2_000);
    const maximumText = JSON.stringify({
      body: maximumBody,
      claimedName: "🙂".repeat(40),
      idempotencyKey: '"'.repeat(64),
    });
    expect(Buffer.byteLength(maximumBody)).toBe(8_000);
    expect(Buffer.byteLength(maximumText)).toBeGreaterThan(8_000);
    const headers = {
      host: PUBLIC_HOST,
      origin: `https://${PUBLIC_HOST}`,
      cookie: `${session.cookie}; ${session.profileCookie}`,
      "x-dohc-link-session": session.discriminator,
      "content-type": "application/json",
    };

    const accepted = await sendHttpRequest(server.port, "/api/view/discussion", {
      method: "POST",
      headers: {
        ...headers,
        "content-length": Buffer.byteLength(maximumText),
      },
      body: maximumText,
    });
    expect(accepted.statusCode).toBe(200);
    await readResponse(accepted);
    expect(discussions).toHaveLength(1);
    expect(discussions[0]).toMatchObject({
      authorization: `LinkCapability ${CAPABILITY_TOKEN}`,
      body: Buffer.from(maximumText),
      exchangeKey: RELAY_EXCHANGE_KEY,
      profileSecret: session.profileCookie.split("=", 2)[1],
    });

    const oversizedBody = JSON.stringify({
      body: "x".repeat(MAX_REQUEST_BODY_BYTES),
      idempotencyKey: "adapter-oversized-transport",
    });
    expect(Buffer.byteLength(oversizedBody)).toBeGreaterThan(MAX_REQUEST_BODY_BYTES);
    const refused = await sendHttpRequest(server.port, "/api/view/discussion", {
      method: "POST",
      headers: {
        ...headers,
        "content-length": Buffer.byteLength(oversizedBody),
      },
      body: oversizedBody,
    });
    expect(refused.statusCode).toBe(404);
    expect(await readResponse(refused)).toBe(shareWebRefusalBody);
    expect(refused.headers["cache-control"]).toBe("private, no-store");
    expect(refused.headers["x-robots-tag"]).toBe("noindex, nofollow, noarchive");
    expect(discussions).toHaveLength(1);

    const followUpBody = JSON.stringify({
      body: "after refusal",
      idempotencyKey: "adapter-follow-up",
    });
    const followUp = await sendHttpRequest(server.port, "/api/view/discussion", {
      method: "POST",
      headers: {
        ...headers,
        "content-length": Buffer.byteLength(followUpBody),
      },
      body: followUpBody,
    });
    expect(followUp.statusCode).toBe(200);
    await readResponse(followUp);
    expect(discussions).toHaveLength(2);
  });

  it("streams authenticated app binary uploads and file reads through the relay", async () => {
    const publicationId = "b".repeat(64);
    const bundleBytes = Buffer.from("console.log('ready');");
    const bundleSha = createHash("sha256").update(bundleBytes).digest("hex");
    const payload = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(64 * 1024, 0x41)]);
    const payloadSha = createHash("sha256").update(payload).digest("hex");
    const relayUploadBodies: Array<{ meta: Record<string, unknown>; bytes: Buffer }> = [];
    const storedFile = {
      fileId: "file_0123456789abcdef",
      name: "large.pdf",
      contentType: "application/pdf",
      byteLength: payload.byteLength,
      sha256: payloadSha,
    };
    const relayServer = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      request.on("end", () => {
        if (request.method === "POST" && request.url === "/sync/link-exchange") {
          response.setHeader("content-type", "application/json");
          response.end(
            JSON.stringify({
              ok: true,
              grantId: "grant-app-upload",
              capabilityToken: CAPABILITY_TOKEN,
              capabilityExpiresAtMs: Date.now() + 45 * 60_000,
            }),
          );
          return;
        }
        if (
          request.method === "GET" &&
          request.url === `/sync/link/app-publications/${publicationId}`
        ) {
          response.setHeader("content-type", "application/json");
          response.end(
            JSON.stringify({
              publicationId,
              authorityRevision: 1,
              files: [
                {
                  path: "bundle.js",
                  contentType: "text/javascript; charset=utf-8",
                  sha256: bundleSha,
                  byteLength: bundleBytes.byteLength,
                },
              ],
            }),
          );
          return;
        }
        if (
          request.method === "GET" &&
          request.url ===
            `/sync/link/app-publications/${publicationId}/blobs/${bundleSha}?authorityRevision=1`
        ) {
          response.setHeader("content-type", "text/javascript; charset=utf-8");
          response.end(bundleBytes);
          return;
        }
        if (
          request.method === "POST" &&
          request.url === `/sync/link/app-publications/${publicationId}/backend/upload`
        ) {
          relayUploadBodies.push({
            meta: JSON.parse(decodeURIComponent(String(request.headers["x-dohc-app-meta"]))),
            bytes: Buffer.concat(chunks),
          });
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ file: storedFile, replayed: false }));
          return;
        }
        if (
          request.method === "POST" &&
          request.url === `/sync/link/app-publications/${publicationId}/backend/file`
        ) {
          response.writeHead(200, {
            "content-type": "application/octet-stream",
            "content-length": payload.byteLength,
            "x-dohc-app-file": encodeURIComponent(JSON.stringify(storedFile)),
          });
          response.end(payload);
          return;
        }
        response.statusCode = 404;
        response.end();
      });
    });
    relayServers.add(relayServer);
    await listenOnEphemeralPort(relayServer);
    const relayAddress = relayServer.address();
    if (!relayAddress || typeof relayAddress === "string") throw new Error("relay did not bind");

    const viewerHost = "viewer.example.com";
    const appDomain = "example.net";
    const server = await startShareWeb({
      relayUrl: `http://127.0.0.1:${relayAddress.port}`,
      publicHost: viewerHost,
      publicOrigin: `https://${viewerHost}`,
      appDomain,
    });

    const exchangeBody = JSON.stringify({ secret: EXCHANGE_SECRET });
    const exchangeResponse = await sendHttpRequest(server.port, "/api/exchange", {
      method: "POST",
      headers: {
        host: viewerHost,
        "content-type": "application/json",
        "content-length": Buffer.byteLength(exchangeBody),
      },
      body: exchangeBody,
    });
    expect(exchangeResponse.statusCode).toBe(200);
    const { session: discriminator } = JSON.parse(await readResponse(exchangeResponse)) as {
      session: string;
    };
    const cookies = (exchangeResponse.headers["set-cookie"] ?? []).map((c) => c.split(";", 1)[0]!);

    const launchBody = JSON.stringify({ discriminator, publicationId });
    const launchResponse = await sendHttpRequest(server.port, "/api/apps/launch", {
      method: "POST",
      headers: {
        host: viewerHost,
        origin: `https://${viewerHost}`,
        cookie: cookies.join("; "),
        "content-type": "application/json",
        "content-length": Buffer.byteLength(launchBody),
      },
      body: launchBody,
    });
    expect(launchResponse.statusCode).toBe(200);
    const launch = JSON.parse(await readResponse(launchResponse)) as {
      action: string;
      handoff: string;
    };
    const appUrl = new URL(launch.action);
    const appHost = appUrl.host;

    const formBody = `handoff=${encodeURIComponent(launch.handoff)}`;
    const bootstrapResponse = await sendHttpRequest(server.port, appUrl.pathname, {
      method: "POST",
      headers: {
        host: appHost,
        origin: `https://${viewerHost}`,
        "content-type": "application/x-www-form-urlencoded",
        "content-length": Buffer.byteLength(formBody),
      },
      body: formBody,
    });
    expect(bootstrapResponse.statusCode).toBe(200);
    const appCookie = (bootstrapResponse.headers["set-cookie"] ?? [])[0]!.split(";", 1)[0]!;
    const bootstrapHtml = await readResponse(bootstrapResponse);
    const proof = /const proof="([^"]+)"/u.exec(bootstrapHtml)?.[1];
    expect(proof).toBeTruthy();

    const meta = encodeURIComponent(
      JSON.stringify({
        id: "upload-64k",
        op: "backend.upload",
        idempotencyKey: "k-64k",
        name: "large.pdf",
        contentType: "application/pdf",
        byteLength: payload.byteLength,
      }),
    );

    const unauth = await sendHttpRequest(server.port, "/backend", {
      method: "POST",
      headers: {
        host: appHost,
        origin: appUrl.origin,
        "content-type": "application/octet-stream",
        "content-length": payload.byteLength,
        "x-dohc-app-meta": meta,
      },
      body: payload,
    });
    expect(unauth.statusCode).toBe(404);
    await readResponse(unauth);
    expect(relayUploadBodies).toHaveLength(0);

    const uploaded = await sendHttpRequest(server.port, "/backend", {
      method: "POST",
      headers: {
        host: appHost,
        origin: appUrl.origin,
        cookie: appCookie,
        "x-dohc-app-proof": proof!,
        "content-type": "application/octet-stream",
        "content-length": payload.byteLength,
        "x-dohc-app-meta": meta,
      },
      body: payload,
    });
    expect(uploaded.statusCode).toBe(200);
    expect(JSON.parse(await readResponse(uploaded))).toMatchObject({
      replayed: false,
      file: { fileId: "file_0123456789abcdef", byteLength: payload.byteLength },
    });
    expect(relayUploadBodies).toEqual([
      {
        meta: {
          authorityRevision: 1,
          idempotencyKey: "k-64k",
          name: "large.pdf",
          contentType: "application/pdf",
          byteLength: payload.byteLength,
        },
        bytes: payload,
      },
    ]);
    const readBody = JSON.stringify({
      id: "read-64k",
      op: "backend.file",
      fileId: storedFile.fileId,
      operation: "receipt",
      input: {},
    });
    const read = await sendHttpRequest(server.port, "/file", {
      method: "POST",
      headers: {
        host: appHost,
        origin: appUrl.origin,
        cookie: appCookie,
        "x-dohc-app-proof": proof!,
        "content-type": "application/json",
        "content-length": Buffer.byteLength(readBody),
      },
      body: readBody,
    });
    expect(read.statusCode).toBe(200);
    expect(JSON.parse(decodeURIComponent(String(read.headers["x-dohc-app-file"])))).toEqual(
      storedFile,
    );
    const chunks: Buffer[] = [];
    for await (const chunk of read) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks)).toEqual(payload);
  });
});

async function startShareWeb(
  options: {
    appDomain?: string;
    devMode?: boolean;
    nodeEnv?: "test" | "production";
    publicEditRelease?: string;
    publicHost?: string;
    publicOrigin?: string;
    relayExchangeKey?: string;
    relayUrl?: string;
    shutdownGracePeriodMs?: number;
    trustedProxies?: string;
    viewerAssetsDir?: string;
  } = {},
): Promise<RunningShareWeb> {
  const relayUrl = options.relayUrl ?? (await startRelay());
  // The adapter refuses to start without viewer assets, and a fresh checkout
  // has no built viewer/dist — every spawn injects a fixture through the test
  // seam so the suite never depends on a Vite build artifact.
  const viewerAssetsDir = options.viewerAssetsDir ?? (await createViewerAssets(true));
  const env = { ...process.env };
  delete env.DOHC_SHARE_WEB_DEV;
  delete env.DOHC_PUBLIC_EDIT_RELEASE;
  delete env.DOHC_SHARE_WEB_LINK_LIVE_LIMITS;
  if (options.publicEditRelease !== undefined)
    env.DOHC_PUBLIC_EDIT_RELEASE = options.publicEditRelease;
  delete env.DOHC_SHARE_WEB_TEST_SHUTDOWN_GRACE_PERIOD_MS;
  delete env.DOHC_SHARE_WEB_TEST_VIEWER_ASSETS_DIR;
  delete env.DOHC_SHARE_WEB_TRUSTED_PROXIES;
  delete env.DOHC_SHARE_WEB_RELAY_EXCHANGE_KEY;
  delete env.DOHC_SHARE_WEB_INTERNAL_HOSTS;
  delete env.DOHC_SHARE_WEB_APP_DOMAIN;
  delete env.DOHC_SHARE_WEB_PUBLIC_ORIGIN;
  if (options.devMode !== false) env.DOHC_SHARE_WEB_DEV = "1";
  if (options.appDomain !== undefined) env.DOHC_SHARE_WEB_APP_DOMAIN = options.appDomain;
  if (options.publicOrigin !== undefined) env.DOHC_SHARE_WEB_PUBLIC_ORIGIN = options.publicOrigin;
  if (options.shutdownGracePeriodMs !== undefined) {
    env.DOHC_SHARE_WEB_TEST_SHUTDOWN_GRACE_PERIOD_MS = String(options.shutdownGracePeriodMs);
  }
  if (options.trustedProxies !== undefined) {
    env.DOHC_SHARE_WEB_TRUSTED_PROXIES = options.trustedProxies;
  }
  if (options.relayExchangeKey !== undefined) {
    env.DOHC_SHARE_WEB_RELAY_EXCHANGE_KEY = options.relayExchangeKey;
    env.DOHC_SHARE_WEB_INTERNAL_HOSTS = "share-web:1790";
  }
  env.DOHC_SHARE_WEB_TEST_VIEWER_ASSETS_DIR = viewerAssetsDir;
  const mainUrl = new URL("./main.ts", import.meta.url);
  const childArguments =
    process.platform === "win32"
      ? [
          "--import",
          "tsx",
          "--input-type=module",
          "--eval",
          `process.on("message", (message) => { if (message === "SIGTERM") process.emit("SIGTERM"); }); await import(${JSON.stringify(mainUrl.href)});`,
        ]
      : ["--import", "tsx", fileURLToPath(mainUrl)];
  const child = spawn(process.execPath, childArguments, {
    env: {
      ...env,
      NODE_ENV: options.nodeEnv ?? "test",
      DOHC_SHARE_WEB_RELAY_URL: relayUrl,
      DOHC_SHARE_WEB_PUBLIC_RELAY_URL: relayUrl,
      DOHC_SHARE_WEB_PUBLIC_HOSTS: options.publicHost ?? PUBLIC_HOST,
      DOHC_SHARE_WEB_PORT: "0",
      DOHC_SHARE_WEB_BIND: "127.0.0.1",
    },
    stdio: ["pipe", "pipe", "pipe", "ipc"],
    windowsHide: true,
  }) as ChildProcessWithoutNullStreams;
  children.add(child);
  child.stdin.end();
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");

  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  const port = await new Promise<number>((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error(`share-web did not start\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, SHARE_WEB_START_TIMEOUT_MS);
    const inspectStdout = (): void => {
      const match = /SHARE_WEB_LISTENING host=[^ ]+ port=(\d+)/u.exec(stdout);
      if (!match) return;
      clearTimeout(timeout);
      child.stdout.off("data", inspectStdout);
      resolve(Number(match[1]));
    };
    child.stdout.on("data", inspectStdout);
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      children.delete(child);
      reject(
        new Error(
          `share-web exited before listening (code=${String(code)}, signal=${String(signal)})\n` +
            `stdout:\n${stdout}\nstderr:\n${stderr}`,
        ),
      );
    });
  });

  return { child, port, stderr: () => stderr };
}

async function createViewerAssets(withIndex: boolean): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "dohc-share-web-viewer-"));
  viewerAssetRoots.add(root);
  if (withIndex) await writeFile(join(root, "index.html"), VIEWER_HTML);
  return root;
}

async function exchangeSession(port: number): Promise<LinkSession> {
  const requestBody = JSON.stringify({ secret: EXCHANGE_SECRET });
  const response = await sendHttpRequest(port, "/api/exchange", {
    method: "POST",
    headers: {
      host: PUBLIC_HOST,
      "content-type": "application/json",
      "content-length": Buffer.byteLength(requestBody),
    },
    body: requestBody,
  });
  expect(response.statusCode).toBe(200);
  const body = JSON.parse(await readResponse(response)) as { session: string };
  const setCookies = response.headers["set-cookie"] ?? [];
  expect(setCookies).toHaveLength(2);
  const cookie = setCookies.find(
    (value) => value.startsWith("dohc_share_") && !value.startsWith("dohc_share_profile_"),
  );
  const profileCookie = setCookies.find((value) => value.startsWith("dohc_share_profile_"));
  expect(cookie).toBeDefined();
  expect(profileCookie).toBeDefined();
  for (const setCookie of setCookies) {
    expect(setCookie).toContain("; Path=/;");
    expect(setCookie).toContain("; Secure;");
    expect(setCookie).toContain("; HttpOnly;");
    expect(setCookie).toContain("; SameSite=Strict");
    expect(setCookie).not.toMatch(/(?:^|;)\s*Domain=/iu);
  }
  return {
    cookie: cookie!.split(";", 1)[0]!,
    profileCookie: profileCookie!.split(";", 1)[0]!,
    discriminator: body.session,
  };
}

function sendHttpRequest(
  port: number,
  path: string,
  options: { body?: string | Buffer; headers: Record<string, string | number>; method: string },
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const request = requestHttp({ host: "127.0.0.1", port, path, ...options }, resolve);
    request.once("error", reject);
    request.end(options.body);
  });
}

function readResponse(response: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    response.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    response.once("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    response.once("error", reject);
  });
}

async function settleWithin<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ kind: "settled"; value: T } | { kind: "timeout" }> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<{ kind: "timeout" }>((resolve) => {
    timeout = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs);
  });
  try {
    return await Promise.race([
      promise.then((value) => ({ kind: "settled" as const, value })),
      timedOut,
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

async function startRelay(
  onExchangeBody?: (body: Buffer) => void,
  onExchangeRequest?: (request: IncomingMessage) => void,
): Promise<string> {
  const server = createServer((request, response) => {
    if (request.method !== "POST" || request.url !== "/sync/link-exchange") {
      request.resume();
      response.statusCode = 404;
      response.end();
      return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      onExchangeBody?.(Buffer.concat(chunks));
      onExchangeRequest?.(request);
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          ok: true,
          grantId: "grant-integration",
          capabilityToken: CAPABILITY_TOKEN,
          capabilityExpiresAtMs: Date.now() + 45 * 60_000,
        }),
      );
    });
  });
  relayServers.add(server);
  await new Promise<void>((resolve, reject) => {
    const fail = (error: Error): void => reject(error);
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", fail);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("test relay did not bind to a TCP port");
  }
  return `http://127.0.0.1:${address.port}`;
}

async function startDiscussionRelay(discussions: CapturedDiscussionRequest[]): Promise<string> {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      if (request.method === "POST" && request.url === "/sync/link-exchange") {
        response.setHeader("content-type", "application/json");
        response.end(
          JSON.stringify({
            ok: true,
            grantId: "grant-discussion-integration",
            capabilityToken: CAPABILITY_TOKEN,
            capabilityExpiresAtMs: Date.now() + 45 * 60_000,
          }),
        );
        return;
      }
      if (request.method === "POST" && request.url === "/sync/link/discussion") {
        discussions.push({
          authorization: request.headers.authorization,
          body: Buffer.concat(chunks),
          exchangeKey: request.headers["x-dohc-relay-exchange-key"] as string | undefined,
          profileSecret: request.headers["x-dohc-link-profile-secret"] as string | undefined,
        });
        response.setHeader("content-type", "application/json");
        response.end(
          JSON.stringify({
            ok: true,
            message: {
              messageId: `message-${discussions.length}`,
              createdAtMs: discussions.length,
              deleted: false,
              body: "accepted",
              author: {
                kind: "link",
                displayName: "Integration profile",
                unverified: true,
              },
            },
          }),
        );
        return;
      }
      response.statusCode = 404;
      response.end();
    });
  });
  relayServers.add(server);
  await listenOnEphemeralPort(server);
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("discussion test relay did not bind to a TCP port");
  }
  return `http://127.0.0.1:${address.port}`;
}

async function listenOnEphemeralPort(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const fail = (error: Error): void => reject(error);
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", fail);
      resolve();
    });
  });
}

async function stopShareWeb(child: ChildProcessWithoutNullStreams): Promise<void> {
  children.delete(child);
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = waitForExit(child);
  child.kill();
  const gracefulExit = await settleWithin(exited, STOP_SHARE_WEB_DEADLINE_MS);
  if (gracefulExit.kind === "settled") return;

  const pid = child.pid ?? "unknown";
  let signalSent: boolean;
  try {
    signalSent = child.kill("SIGKILL");
  } catch (error) {
    throw new Error(
      `share-web child pid=${String(pid)} exceeded the ` +
        `${String(STOP_SHARE_WEB_DEADLINE_MS)} ms stop deadline; ` +
        "failed to send SIGKILL",
      { cause: error },
    );
  }
  const forcedExit = await settleWithin(exited, SIGKILL_EXIT_TIMEOUT_MS);
  const forcedExitDiagnostic =
    forcedExit.kind === "timeout"
      ? `timed out after ${String(SIGKILL_EXIT_TIMEOUT_MS)} ms`
      : `code=${String(forcedExit.value.code)}, signal=${String(forcedExit.value.signal)}`;
  throw new Error(
    `share-web child pid=${String(pid)} exceeded the ` +
      `${String(STOP_SHARE_WEB_DEADLINE_MS)} ms stop deadline; ` +
      `SIGKILL sent=${String(signalSent)}; forced exit ${forcedExitDiagnostic}`,
  );
}

function waitForExit(
  child: ChildProcessWithoutNullStreams,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
}

async function stopRelay(server: Server): Promise<void> {
  relayServers.delete(server);
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

function sendExchange(
  port: number,
  forwardedFor: string,
  malformed = false,
): Promise<RawSocketResult> {
  const body = malformed ? "{" : JSON.stringify({ secret: EXCHANGE_SECRET });
  return sendRawRequest(
    port,
    "POST /api/exchange HTTP/1.1\r\n" +
      `Host: ${PUBLIC_HOST}\r\n` +
      "Content-Type: application/json\r\n" +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      `X-Forwarded-For: ${forwardedFor}\r\n` +
      "Connection: close\r\n\r\n" +
      body,
  );
}

function sendRawRequest(port: number, request: string): Promise<RawSocketResult> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const chunks: Buffer[] = [];
    let settled = false;
    const settle = (result: RawSocketResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    socket.once("connect", () => socket.write(request));
    socket.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    socket.once("error", (error) => {
      settle({ kind: "socket-error", error: error.message });
    });
    socket.once("close", () => {
      if (chunks.length === 0) {
        settle({ kind: "socket-close" });
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      const status = /^HTTP\/1\.1 (\d{3})/u.exec(raw);
      settle({
        kind: "response",
        raw,
        status: status ? Number(status[1]) : null,
      });
    });
  });
}

function streamChunkedRequestWithoutEnd(port: number, body: Buffer): StreamingRequest {
  const socket = connect({ host: "127.0.0.1", port });
  const chunks: Buffer[] = [];
  let settled = false;
  let finishedBody = false;
  let socketError: string | undefined;
  let resolveResponse: (result: RawSocketResult) => void = () => undefined;
  const response = new Promise<RawSocketResult>((resolve) => {
    resolveResponse = resolve;
  });
  const settle = (result: RawSocketResult): void => {
    if (settled) return;
    settled = true;
    resolveResponse(result);
  };
  socket.once("connect", () => {
    socket.write(
      "POST /api/exchange HTTP/1.1\r\n" +
        `Host: ${PUBLIC_HOST}\r\n` +
        "Content-Type: application/json\r\n" +
        "Transfer-Encoding: chunked\r\n" +
        "Connection: close\r\n\r\n" +
        `${body.length.toString(16)}\r\n`,
    );
    socket.write(body);
    socket.write("\r\n");
  });
  socket.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
  socket.once("error", (error) => {
    socketError = error.message;
  });
  socket.once("close", () => {
    if (chunks.length === 0) {
      settle(
        socketError === undefined
          ? { kind: "socket-close" }
          : { kind: "socket-error", error: socketError },
      );
      return;
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    const status = /^HTTP\/1\.1 (\d{3})/u.exec(raw);
    settle({
      kind: "response",
      raw,
      status: status ? Number(status[1]) : null,
    });
  });
  return {
    destroy: () => socket.destroy(),
    finishBody: () => {
      if (finishedBody || socket.destroyed) return;
      finishedBody = true;
      socket.write("0\r\n\r\n");
    },
    response,
  };
}
