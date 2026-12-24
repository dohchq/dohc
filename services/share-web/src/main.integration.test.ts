import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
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
});

async function startShareWeb(): Promise<RunningShareWeb> {
  const relayUrl = await startRelay();
  // The adapter refuses to start without viewer assets, and a fresh checkout
  // has no built viewer/dist — every spawn injects a fixture through the test
  // seam so the suite never depends on a Vite build artifact.
  const viewerAssetsDir = await createViewerAssets();
  const env = { ...process.env };
  delete env.DOHC_SHARE_WEB_DEV;
  delete env.DOHC_PUBLIC_EDIT_RELEASE;
  delete env.DOHC_SHARE_WEB_LINK_LIVE_LIMITS;
  delete env.DOHC_SHARE_WEB_TEST_SHUTDOWN_GRACE_PERIOD_MS;
  delete env.DOHC_SHARE_WEB_TEST_VIEWER_ASSETS_DIR;
  delete env.DOHC_SHARE_WEB_TRUSTED_PROXIES;
  delete env.DOHC_SHARE_WEB_RELAY_EXCHANGE_KEY;
  delete env.DOHC_SHARE_WEB_INTERNAL_HOSTS;
  delete env.DOHC_SHARE_WEB_APP_DOMAIN;
  delete env.DOHC_SHARE_WEB_PUBLIC_ORIGIN;
  env.DOHC_SHARE_WEB_DEV = "1";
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
      NODE_ENV: "test",
      DOHC_SHARE_WEB_RELAY_URL: relayUrl,
      DOHC_SHARE_WEB_PUBLIC_RELAY_URL: relayUrl,
      DOHC_SHARE_WEB_PUBLIC_HOSTS: PUBLIC_HOST,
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

async function createViewerAssets(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "dohc-share-web-viewer-"));
  viewerAssetRoots.add(root);
  await writeFile(join(root, "index.html"), VIEWER_HTML);
  return root;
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

async function startRelay(): Promise<string> {
  const server = createServer((request, response) => {
    if (request.method !== "POST" || request.url !== "/sync/link-exchange") {
      request.resume();
      response.statusCode = 404;
      response.end();
      return;
    }
    request.resume();
    request.on("end", () => {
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

function sendExchange(port: number, forwardedFor: string): Promise<RawSocketResult> {
  const body = JSON.stringify({ secret: EXCHANGE_SECRET });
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
