import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type Server,
} from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test as base } from "@playwright/test";
import { ensureLocalhostTls } from "../src/testing/device-control/localhostTls.js";
import { buildHarnessEnvironment } from "./harnessEnvironment";

const LOOPBACK_HOST = "127.0.0.1";
const CROSS_SITE_HOST = "localhost";
const RELAY_STARTUP_TIMEOUT_MS = 45_000;
const SHARE_WEB_STARTUP_TIMEOUT_MS = 45_000;
const CHILD_STOP_TIMEOUT_MS = 15_000;
const FORCED_STOP_TIMEOUT_MS = 2_000;
const STACK_START_ATTEMPTS = 3;
const BUILD_VIEWER_COMMAND = "pnpm --filter @dohc/share-web build";

interface ServiceProcess {
  child: ChildProcess;
  label: string;
  stderr: () => string;
  stdout: () => string;
}

export interface RunningStack {
  /** share-web behind HTTPS, as the relay names it, when the spec asked for `httpsFront`; otherwise null. */
  httpsUrl: string | null;
  relayDbPath: string;
  relayUrl: string;
  /** Stops share-web and starts a new process on the same address, as an upgrade does. */
  restartShareWeb: () => Promise<void>;
  shareWebUrl: string;
  stop: () => Promise<void>;
}

export interface SeedFile {
  content: string | Uint8Array;
  contentKind?: "text" | "binary";
  path: string;
}

export interface SeedShareOptions {
  access?: "view" | "comment";
  files: readonly SeedFile[];
  ownerUserId?: string;
  paths?: readonly string[];
  recipientUserId?: string;
  relayUrl: string;
  versionId?: string;
  workspaceId?: string;
}

export interface SeededFile {
  blobSha256: string;
  momentId: string;
  objectId: string;
  path: string;
}

export interface SeededShare {
  access: "view" | "comment";
  files: SeededFile[];
  grantId: string;
  ownerUserId: string;
  recipientUserId: string;
  secret: string;
  shareId: string;
  versionId: string | null;
  workspaceId: string;
}

export interface SeededLink {
  grantId: string;
  secret: string;
}

export interface ProbeRequest {
  headers: Record<string, string>;
  method: string;
  origin: "cross-site" | "same-hostname";
  path: string;
}

export interface RunningProbe {
  requests: ProbeRequest[];
  sameHostnameUrl: string;
  stop: () => Promise<void>;
  url: string;
}

function packageRoots(): { relay: string; shareWeb: string } {
  return {
    relay: fileURLToPath(new URL("../../sync-relay/", import.meta.url)),
    shareWeb: fileURLToPath(new URL("../", import.meta.url)),
  };
}

function serviceArguments(mainUrl: URL): string[] {
  if (process.platform !== "win32") {
    return ["--import", "tsx/esm", fileURLToPath(mainUrl)];
  }
  return [
    "--import",
    "tsx",
    "--input-type=module",
    "--eval",
    `process.on("message", (message) => { if (message === "SIGTERM") process.emit("SIGTERM"); }); await import(${JSON.stringify(mainUrl.href)});`,
  ];
}

function spawnService(
  label: string,
  mainUrl: URL,
  cwd: string,
  env: NodeJS.ProcessEnv,
): ServiceProcess {
  const child = spawn(process.execPath, serviceArguments(mainUrl), {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });
  if (!child.stdout || !child.stderr) {
    child.kill();
    throw new Error(`${label} child did not expose piped output`);
  }

  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  return {
    child,
    label,
    stderr: () => stderr,
    stdout: () => stdout,
  };
}

function waitForListening(
  service: ServiceProcess,
  pattern: RegExp,
  timeoutMs: number,
): Promise<RegExpExecArray> {
  return new Promise((resolve, reject) => {
    const { child } = service;
    const finish = (error?: Error, match?: RegExpExecArray): void => {
      clearTimeout(timeout);
      child.stdout?.off("data", inspectStdout);
      child.off("error", onError);
      child.off("close", onClose);
      if (error) reject(error);
      else if (match) resolve(match);
    };
    const diagnostics = (): string => `stdout:\n${service.stdout()}\nstderr:\n${service.stderr()}`;
    const inspectStdout = (): void => {
      const match = pattern.exec(service.stdout());
      if (match) finish(undefined, match);
    };
    const onError = (error: Error): void => {
      finish(
        new Error(`${service.label} child failed to start\n${diagnostics()}`, { cause: error }),
      );
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
      finish(
        new Error(
          `${service.label} exited before listening (code=${String(code)}, signal=${String(signal)})\n${diagnostics()}`,
        ),
      );
    };
    const timeout = setTimeout(() => {
      finish(
        new Error(
          `${service.label} did not report its listening port within ${String(timeoutMs)} ms\n${diagnostics()}`,
        ),
      );
    }, timeoutMs);
    child.stdout?.on("data", inspectStdout);
    child.once("error", onError);
    child.once("close", onClose);
    inspectStdout();
  });
}

function waitForExit(
  child: ChildProcess,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
}

async function settleWithin<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ kind: "settled"; value: T } | { kind: "timeout" }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ kind: "timeout" }>((resolve) => {
    timer = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs);
  });
  try {
    return await Promise.race([
      promise.then((value) => ({ kind: "settled" as const, value })),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function stopService(service: ServiceProcess): Promise<void> {
  const { child } = service;
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = waitForExit(child);
  if (process.platform === "win32" && child.connected) {
    child.send("SIGTERM");
  } else {
    child.kill("SIGTERM");
  }
  if ((await settleWithin(exit, CHILD_STOP_TIMEOUT_MS)).kind === "settled") return;

  child.kill("SIGKILL");
  if ((await settleWithin(exit, FORCED_STOP_TIMEOUT_MS)).kind === "timeout") {
    throw new Error(
      `${service.label} child pid=${String(child.pid ?? "unknown")} did not exit after SIGKILL\n` +
        `stdout:\n${service.stdout()}\nstderr:\n${service.stderr()}`,
    );
  }
}

async function allocatePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once("error", onError);
    server.listen(0, LOOPBACK_HOST, () => {
      server.off("error", onError);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("port allocator did not bind a loopback TCP port");
  }
  const { port } = address;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  return port;
}

// A TLS proxy in front of share-web, as a deployment has. share-web names its
// agent sign-in addresses https://<Host>, so the MCP sign-in needs one. The
// proxy keeps the Host header.
async function startHttpsFront(
  shareWebPort: number,
): Promise<{ server: HttpsServer; url: string }> {
  const tls = await ensureLocalhostTls();
  const server = createHttpsServer(
    { key: await readFile(tls.key), cert: await readFile(tls.certificate) },
    (incoming, outgoing) => {
      const forwarded = httpRequest(
        {
          hostname: LOOPBACK_HOST,
          port: shareWebPort,
          method: incoming.method,
          path: incoming.url,
          headers: incoming.headers,
        },
        (answer) => {
          outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(outgoing);
        },
      );
      forwarded.once("error", () => outgoing.destroy());
      incoming.pipe(forwarded);
    },
  );
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once("error", onError);
    server.listen(0, LOOPBACK_HOST, () => {
      server.off("error", onError);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("HTTPS front did not bind a loopback TCP port");
  }
  return { server, url: `https://${LOOPBACK_HOST}:${String(address.port)}` };
}

// The relay and share-web each need the other's address before they start, so share-web's port is picked first and
// another process can take it before share-web listens. Only that failure starts the stack again, on a new port.
async function startStack(options: { httpsFront: boolean }): Promise<RunningStack> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await startStackOnce(options);
    } catch (error) {
      if (attempt === STACK_START_ATTEMPTS || !lostShareWebPort(error)) throw error;
    }
  }
}

function lostShareWebPort(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.startsWith("share-web exited before listening") &&
    error.message.includes(`listen EADDRINUSE: address already in use ${LOOPBACK_HOST}:`)
  );
}

async function startStackOnce(options: { httpsFront: boolean }): Promise<RunningStack> {
  const roots = packageRoots();
  const viewerIndex = join(roots.shareWeb, "viewer", "dist", "index.html");
  try {
    await access(viewerIndex);
  } catch {
    throw new Error(
      `share-web viewer assets are missing at ${viewerIndex}. Run: ${BUILD_VIEWER_COMMAND}`,
    );
  }

  const shareWebPort = await allocatePort();
  const shareWebUrl = `http://${LOOPBACK_HOST}:${String(shareWebPort)}`;
  const tempRoot = await mkdtemp(join(tmpdir(), "dohc-share-web-browser-"));
  const relayDbPath = join(tempRoot, "relay.sqlite");
  const relayExchangeKey = randomBytes(32).toString("base64url");
  const relayLinkKey = randomBytes(32).toString("base64url");
  const relayEnv = buildHarnessEnvironment(process.env, {
    NODE_ENV: "test",
    SYNC_RELAY_TEST_AUTH: "1",
    SYNC_RELAY_PORT: "0",
    SYNC_RELAY_DB_PATH: relayDbPath,
    DOHC_RELAY_EXCHANGE_KEY: relayExchangeKey,
    DOHC_RELAY_LINK_KEY: relayLinkKey,
    DOHC_RELAY_SHARE_WEB_ORIGIN: shareWebUrl,
    DOHC_RELAY_SHARE_WEB_URL: shareWebUrl,
    FORCE_COLOR: "0",
  });
  const shareWebEnv = buildHarnessEnvironment(process.env, {
    NODE_ENV: "test",
    DOHC_SHARE_WEB_RELAY_EXCHANGE_KEY: relayExchangeKey,
    DOHC_SHARE_WEB_SESSION_SEAL_KEY: randomBytes(32).toString("base64url"),
    DOHC_SHARE_WEB_PUBLIC_HOSTS: `${LOOPBACK_HOST}:${String(shareWebPort)}`,
    DOHC_SHARE_WEB_INTERNAL_HOSTS: `${LOOPBACK_HOST}:${String(shareWebPort)}`,
    DOHC_SHARE_WEB_PORT: String(shareWebPort),
    DOHC_SHARE_WEB_BIND: LOOPBACK_HOST,
    FORCE_COLOR: "0",
  });

  const services: ServiceProcess[] = [];
  let httpsFront: { server: HttpsServer; url: string } | null = null;
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    const failures: unknown[] = [];
    if (httpsFront) {
      try {
        await stopServer(httpsFront.server);
      } catch (error) {
        failures.push(error);
      }
    }
    for (const service of [...services].reverse()) {
      try {
        await stopService(service);
      } catch (error) {
        failures.push(error);
      }
    }
    try {
      await rm(tempRoot, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, "browser-isolation stack cleanup failed");
    }
  };

  try {
    if (options.httpsFront) {
      httpsFront = await startHttpsFront(shareWebPort);
      relayEnv.DOHC_RELAY_SHARE_WEB_ORIGIN = httpsFront.url;
      shareWebEnv.DOHC_SHARE_WEB_PUBLIC_HOSTS = `${LOOPBACK_HOST}:${String(shareWebPort)},${new URL(httpsFront.url).host}`;
    }
    const relay = spawnService(
      "sync relay",
      new URL("../../sync-relay/src/main.ts", import.meta.url),
      roots.relay,
      relayEnv,
    );
    services.push(relay);
    const relayMatch = await waitForListening(
      relay,
      /SYNC_RELAY_LISTENING host=([^\s]+) port=(\d+)/u,
      RELAY_STARTUP_TIMEOUT_MS,
    );
    const relayUrl = `http://${relayMatch[1]}:${relayMatch[2]}`;
    shareWebEnv.DOHC_SHARE_WEB_RELAY_URL = relayUrl;
    shareWebEnv.DOHC_SHARE_WEB_PUBLIC_RELAY_URL = relayUrl;

    const startShareWeb = async (): Promise<ServiceProcess> => {
      const shareWeb = spawnService(
        "share-web",
        new URL("../src/main.ts", import.meta.url),
        roots.shareWeb,
        shareWebEnv,
      );
      services.push(shareWeb);
      const shareWebMatch = await waitForListening(
        shareWeb,
        /SHARE_WEB_LISTENING host=([^\s]+) port=(\d+)/u,
        SHARE_WEB_STARTUP_TIMEOUT_MS,
      );
      if (Number(shareWebMatch[2]) !== shareWebPort) {
        throw new Error(
          `share-web listened on ${shareWebMatch[2]} instead of pre-allocated port ${String(shareWebPort)}`,
        );
      }
      return shareWeb;
    };
    let shareWeb = await startShareWeb();

    return {
      httpsUrl: httpsFront?.url ?? null,
      relayDbPath,
      relayUrl,
      restartShareWeb: async () => {
        await stopService(shareWeb);
        services.splice(services.indexOf(shareWeb), 1);
        shareWeb = await startShareWeb();
      },
      shareWebUrl,
      stop,
    };
  } catch (error) {
    try {
      await stop();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "browser-isolation stack startup failed");
    }
    throw error;
  }
}

function encodedSegment(value: string): string {
  return encodeURIComponent(value);
}

function randomId(prefix: string): string {
  return `${prefix}-${randomBytes(8).toString("hex")}`;
}

export function ownerHeaders(ownerUserId: string, json = false): Headers {
  const headers = new Headers({ authorization: `Bearer test:${ownerUserId}` });
  if (json) headers.set("content-type", "application/json");
  return headers;
}

async function expectHttpOk(response: Response, operation: string): Promise<Response> {
  if (response.ok) return response;
  const responseBody = await response.text();
  throw new Error(
    `${operation} failed with HTTP ${String(response.status)} ${response.statusText}: ${responseBody}`,
  );
}

async function responseObject(
  response: Response,
  operation: string,
): Promise<Record<string, unknown>> {
  await expectHttpOk(response, operation);
  return (await response.json()) as Record<string, unknown>;
}

function requiredString(value: unknown, field: string, operation: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${operation} returned no ${field}`);
  }
  return value;
}

export async function seedShare(options: SeedShareOptions): Promise<SeededShare> {
  if (options.files.length === 0) throw new Error("seedShare requires at least one file");
  const workspaceId = options.workspaceId ?? randomId("workspace-browser");
  const ownerUserId = options.ownerUserId ?? randomId("owner-browser");
  const recipientUserId = options.recipientUserId ?? randomId("recipient-browser");
  const workspacePath = `/sync/${encodedSegment(workspaceId)}`;
  const relayUrl = options.relayUrl.replace(/\/+$/u, "");
  const shareAccess = options.access ?? "view";

  await expectHttpOk(
    await fetch(`${relayUrl}/sync/workspaces`, {
      method: "POST",
      headers: ownerHeaders(ownerUserId, true),
      body: JSON.stringify({ workspaceId }),
    }),
    "create workspace",
  );

  const seededFiles: SeededFile[] = [];
  for (const file of options.files) {
    const bytes = Buffer.from(file.content);
    const blobSha256 = createHash("sha256").update(bytes).digest("hex");
    await expectHttpOk(
      await fetch(`${relayUrl}${workspacePath}/blobs/${blobSha256}`, {
        method: "PUT",
        headers: ownerHeaders(ownerUserId),
        body: bytes,
      }),
      `upload ${file.path}`,
    );
    seededFiles.push({
      blobSha256,
      momentId: randomId("moment-browser"),
      objectId: randomId("object-browser"),
      path: file.path,
    });
  }

  const recordedAtMs = Date.now();
  await expectHttpOk(
    await fetch(`${relayUrl}${workspacePath}/log`, {
      method: "POST",
      headers: ownerHeaders(ownerUserId, true),
      body: JSON.stringify({
        originId: randomId("origin-browser"),
        ops: seededFiles.map((seededFile, index) => {
          const fixture = options.files[index]!;
          return {
            originSeq: index,
            opKind: "moment.append",
            recordedAtMs: recordedAtMs + index,
            payload: {
              momentId: seededFile.momentId,
              versionId: options.versionId ?? "main",
              objectId: seededFile.objectId,
              path: seededFile.path,
              recordedAtMs: recordedAtMs + index,
              operation: "write",
              payloadBeforeBlobSha256: null,
              payloadBeforePath: null,
              payloadAfterBlobSha256: seededFile.blobSha256,
              payloadAfterPath: seededFile.path,
              ...(fixture.contentKind === "binary" ? { payloadAfterContentKind: "binary" } : {}),
              metadata: { origin: "user" },
              beforePresent: "null",
            },
          };
        }),
      }),
    }),
    "append seeded moments",
  );

  const share = await responseObject(
    await fetch(`${relayUrl}${workspacePath}/shares`, {
      method: "POST",
      headers: ownerHeaders(ownerUserId, true),
      body: JSON.stringify({
        recipientUserId,
        paths: [...(options.paths ?? (options.versionId === undefined ? ["docs"] : []))],
        ...(options.versionId === undefined ? {} : { versionId: options.versionId }),
        access: shareAccess,
      }),
    }),
    "create path share",
  );
  const shareId = requiredString(share.shareId, "shareId", "create path share");
  const link = await responseObject(
    await fetch(`${relayUrl}${workspacePath}/shares/${encodedSegment(shareId)}/links`, {
      method: "POST",
      headers: ownerHeaders(ownerUserId, true),
      body: JSON.stringify({ access: shareAccess }),
    }),
    "create link grant",
  );
  const publicUrl = new URL(requiredString(link.url, "url", "create link grant"));
  const secret = publicUrl.hash.slice(1);
  if (!/^[A-Za-z0-9_-]{43}$/u.test(secret)) {
    throw new Error(
      `create link grant returned an invalid fragment value (length=${String(secret.length)})`,
    );
  }

  return {
    access: shareAccess,
    files: seededFiles,
    grantId: requiredString(link.grantId, "grantId", "create link grant"),
    ownerUserId,
    recipientUserId,
    secret,
    shareId,
    versionId: options.versionId ?? null,
    workspaceId,
  };
}

export async function createSeededLink(
  relayUrl: string,
  seeded: SeededShare,
  access: "view" | "comment" = "view",
): Promise<SeededLink> {
  const link = await responseObject(
    await fetch(
      `${relayUrl}/sync/${encodedSegment(seeded.workspaceId)}/shares/${encodedSegment(seeded.shareId)}/links`,
      {
        method: "POST",
        headers: ownerHeaders(seeded.ownerUserId, true),
        body: JSON.stringify({ access }),
      },
    ),
    "create another link grant",
  );
  const publicUrl = new URL(requiredString(link.url, "url", "create another link grant"));
  return {
    grantId: requiredString(link.grantId, "grantId", "create another link grant"),
    secret: publicUrl.hash.slice(1),
  };
}

export async function rotateSeededLink(
  relayUrl: string,
  seeded: SeededShare,
  grantId: string,
): Promise<void> {
  await expectHttpOk(
    await fetch(
      `${relayUrl}/sync/shares/${encodedSegment(seeded.shareId)}/links/${encodedSegment(grantId)}/rotate`,
      {
        method: "POST",
        headers: ownerHeaders(seeded.ownerUserId, true),
        body: JSON.stringify({
          workspaceId: seeded.workspaceId,
          expectedDependentGrantIds: [],
        }),
      },
    ),
    "rotate seeded link",
  );
}

export async function revokeSeededLink(
  relayUrl: string,
  seeded: SeededShare,
  grantId: string,
): Promise<void> {
  await expectHttpOk(
    await fetch(`${relayUrl}/sync/shares/${encodedSegment(seeded.shareId)}/revoke`, {
      method: "POST",
      headers: ownerHeaders(seeded.ownerUserId, true),
      body: JSON.stringify({
        workspaceId: seeded.workspaceId,
        grantId,
        expectedDependentGrantIds: [],
      }),
    }),
    "revoke seeded link",
  );
}

function recordedHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  const recorded: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) recorded[name] = Array.isArray(value) ? value.join(", ") : value;
  }
  return recorded;
}

async function listenProbe(
  origin: ProbeRequest["origin"],
  requests: ProbeRequest[],
  host: string,
): Promise<{ port: number; server: Server }> {
  const server = createServer((request, response) => {
    requests.push({
      headers: recordedHeaders(request.headers),
      method: request.method ?? "GET",
      origin,
      path: request.url ?? "/",
    });
    request.resume();
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    });
    response.end("<!doctype html><title>Browser isolation probe</title>");
  });
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once("error", onError);
    server.listen(0, host, () => {
      server.off("error", onError);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("probe server did not bind a loopback TCP port");
  }
  return { port: address.port, server };
}

export async function stopServer(server: Server | HttpsServer): Promise<void> {
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

async function startProbe(): Promise<RunningProbe> {
  const requests: ProbeRequest[] = [];
  const crossSite = await listenProbe("cross-site", requests, CROSS_SITE_HOST);
  try {
    const sameHostname = await listenProbe("same-hostname", requests, LOOPBACK_HOST);
    let stopped = false;
    return {
      requests,
      url: `http://${CROSS_SITE_HOST}:${String(crossSite.port)}`,
      sameHostnameUrl: `http://${LOOPBACK_HOST}:${String(sameHostname.port)}`,
      stop: async () => {
        if (stopped) return;
        stopped = true;
        await Promise.all([stopServer(crossSite.server), stopServer(sameHostname.server)]);
      },
    };
  } catch (error) {
    await stopServer(crossSite.server);
    throw error;
  }
}

interface ShareWebFixtures {
  /** Puts share-web behind an HTTPS front and names that origin to the relay. Set with `test.use`. */
  httpsFront: boolean;
  probe: RunningProbe;
  stack: RunningStack;
}

export const test = base.extend<ShareWebFixtures>({
  httpsFront: [false, { option: true }],
  stack: async ({ httpsFront }, use) => {
    const stack = await startStack({ httpsFront });
    try {
      await use(stack);
    } finally {
      await stack.stop();
    }
  },
  probe: async ({ stack: _stack }, use) => {
    const probe = await startProbe();
    try {
      await use(probe);
    } finally {
      await probe.stop();
    }
  },
});

export { expect };
