import { selfHostLiveProfile } from "../../sync-relay/src/selfHostLiveProfile";
import {
  LIVE_CONNECTION_LIMIT_CLOSE_CODE,
  createLiveBufferBudget,
} from "@dohc/live-session-contract/live-connection";
import { createServer } from "node:http";
import { connect, type Socket } from "node:net";
import { once } from "node:events";
import { WebSocket, WebSocketServer } from "ws";
import { afterEach, expect, it, vi } from "vitest";
import {
  createLiveGateway,
  type LiveGatewayHostReceiveOptions,
  type LiveGatewayHostRoute,
  type LiveGatewayLimits,
  type LiveGatewayOptions,
} from "./liveGateway.js";

const origin = "https://share.example.test";
const discriminator = "abcdefghijkl";
const token = "ab".repeat(32);
const limits: LiveGatewayLimits = {
  maxConnections: 8,
  maxConnectionsPerWorkspace: 96,
  reservedOwnerConnections: 0,
  maxConnectionsPerSession: 3,
  maxConnectionsPerPrincipal: 4,
  maxConnectionsPerGrant: 5,
  maxBufferedBytes: 134217728,
  maxBufferedBytesPerPrincipal: 67108864,
  maxBufferedBytesPerShare: 83886080,
  maxBufferedBytesPerWorkspace: 134217728,
  // Upgrades open a real host socket and forward real frames; a loaded gate host
  // can stall either past 2 s. Tests of these bounds override them.
  maxFrameBytes: 2048,
  maxPendingBytes: 4 * 1024 * 1024,
  maxPendingFrames: 4,
  maxFragments: 8,
  maxBufferedChunks: 16,
  upgradeTimeoutMs: 10_000,
  idleTimeoutMs: 10_000,
  drainTimeoutMs: 100,
};
const session = {
  kind: "named" as const,
  userId: "alice",
  workspaceId: "workspace",
  shareId: "share",
  grantId: "edit",
};
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
});

async function fixture(overrides: Partial<LiveGatewayOptions> = {}) {
  const http = createServer((_request, response) => {
    response.writeHead(404);
    response.end();
  });
  const hostHttp = createServer();
  const hostServer = new WebSocketServer({
    server: hostHttp,
    perMessageDeflate: false,
    autoPong: false,
  });
  const sockets: WebSocket[] = [];
  const rawSockets: Socket[] = [];
  const hosts: WebSocket[] = [];
  hostServer.on("connection", (socket) => {
    socket.on("error", () => undefined);
    hosts.push(socket);
    sockets.push(socket);
  });
  hostHttp.listen(0, "127.0.0.1");
  await once(hostHttp, "listening");
  const hostPort = (hostHttp.address() as { port: number }).port;
  const invalidated = new AbortController();
  const policy = overrides.limits ?? limits;
  const receiveOptions: LiveGatewayHostReceiveOptions = Object.freeze({
    maxPayload: policy.maxFrameBytes,
    maxFragments: policy.maxFragments,
    maxBufferedChunks: policy.maxBufferedChunks,
    closeTimeout: policy.drainTimeoutMs,
    perMessageDeflate: false,
    autoPong: false,
  });
  const makeRoute = async (
    receive: LiveGatewayHostReceiveOptions,
  ): Promise<LiveGatewayHostRoute> => {
    expect(receive).toEqual(receiveOptions);
    expect(Object.isFrozen(receive)).toBe(true);
    const socket = new WebSocket(`ws://127.0.0.1:${hostPort}`, receive);
    sockets.push(socket);
    // once owns connection errors until open. The fixture host sends no early
    // application bytes; this does not prove a production adapter's pause timing.
    await once(socket, "open");
    socket.pause();
    return { socket, invalidated: invalidated.signal };
  };
  const resolve = vi.fn<LiveGatewayOptions["resolveSession"]>(async () => session);
  const open = vi.fn<LiveGatewayOptions["openHostRoute"]>((_input, _signal, receive) =>
    makeRoute(receive),
  );
  const gateway = createLiveGateway({
    publicHosts: new Set(["share.example.test"]),
    publicOrigin: origin,
    limits,
    resolveSession: resolve,
    openHostRoute: open,
    ...overrides,
  });
  const completions: Promise<void>[] = [];
  http.on("upgrade", (request, socket, head) => {
    completions.push(gateway.handleUpgrade(request, socket, head));
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const port = (http.address() as { port: number }).port;

  function browser() {
    const socket = new WebSocket(
      `ws://127.0.0.1:${port}/api/live?session=${discriminator}`,
      ["dohc-live-v1", `dohc-live-ticket.${token}`],
      {
        headers: { host: "share.example.test", origin, cookie: "account=alice" },
        perMessageDeflate: false,
        autoPong: false,
      },
    );
    sockets.push(socket);
    socket.on("error", () => undefined);
    const status = new Promise<number>((accept) => {
      socket.once("open", () => accept(101));
      socket.once("unexpected-response", (_request, response) => {
        response.resume();
        accept(response.statusCode!);
        socket.terminate();
      });
      socket.once("error", () => accept(0));
    });
    const closed = new Promise<[number, string]>((resolve) =>
      socket.once("close", (code, reason) => resolve([code, reason.toString()])),
    );
    return { socket, status, closed };
  }
  async function raw(headers: string[]) {
    const socket = connect(port, "127.0.0.1");
    rawSockets.push(socket);
    socket.on("error", () => undefined);
    let received = "";
    socket.on("data", (bytes) => {
      received += bytes.toString();
    });
    await once(socket, "connect");
    const closed = once(socket, "close");
    socket.write(
      [
        `GET /api/live?session=${discriminator} HTTP/1.1`,
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
        ...headers,
        "",
        "",
      ].join("\r\n"),
    );
    await closed;
    return received;
  }
  cleanups.push(async () => {
    gateway.close();
    for (const socket of sockets) socket.terminate();
    for (const socket of rawSockets) socket.destroy();
    await Promise.all([
      new Promise<void>((accept) => http.close(() => accept())),
      new Promise<void>((accept) => hostServer.close(() => accept())),
      new Promise<void>((accept) => hostHttp.close(() => accept())),
      ...completions,
    ]);
  });
  return {
    gateway,
    browser,
    raw,
    resolve,
    open,
    hosts,
  };
}

it.each([{ headers: ["Host: share.example.test", "Origin: https://evil.example.test"] }])(
  "refuses raw Host/Origin ambiguity before authentication and redemption: $headers",
  async ({ headers }) => {
    const state = await fixture();
    const response = await state.raw([
      ...headers,
      `Sec-WebSocket-Protocol: dohc-live-v1, dohc-live-ticket.${token}`,
    ]);
    expect(response).toContain("HTTP/1.1 404");
    expect(state.resolve).not.toHaveBeenCalled();
    expect(state.open).not.toHaveBeenCalled();
  },
);

it("bounds pending gateway handshakes before authentication", async () => {
  const state = await fixture({ limits: { ...limits, maxConnections: 1 } });
  state.resolve.mockImplementation(
    (_request, _discriminator, signal) =>
      new Promise((resolve) => {
        signal.addEventListener("abort", () => resolve(null), { once: true });
      }),
  );
  state.browser();
  await vi.waitFor(() => expect(state.resolve).toHaveBeenCalledTimes(1));
  state.browser();
  await vi.waitFor(() => expect(state.resolve).toHaveBeenCalledTimes(2));
  expect(await state.browser().status).toBe(404);
  expect(state.resolve).toHaveBeenCalledTimes(2);
  expect(state.open).not.toHaveBeenCalled();
  state.gateway.close();
});

it.each(["principal"])(
  "contains production gateway %s byte pressure and leaves another workspace connected",
  async (scope) => {
    const profile = selfHostLiveProfile(),
      budget = createLiveBufferBudget(profile.gateway.maxBufferedBytes);
    const state = await fixture({ limits: profile.gateway, bufferBudget: budget });
    const browser = state.browser();
    expect(await browser.status).toBe(101);
    const size = profile.gateway.maxBufferedBytesPerPrincipal;
    const key = JSON.stringify([scope, "named", session.userId]);
    const release = budget.reserve(size, [[key, size]]);
    try {
      browser.socket.send(Buffer.alloc(1));
      await vi.waitFor(() => expect(browser.socket.readyState).toBe(WebSocket.CLOSED), {
        timeout: 2000,
      });
      expect(await browser.closed).toEqual([LIVE_CONNECTION_LIMIT_CLOSE_CODE, "live_buffer_limit"]);
      state.resolve.mockResolvedValue({
        ...session,
        userId: "other-person",
        workspaceId: "other-workspace",
        shareId: "other-share",
      });
      const other = state.browser();
      expect(await other.status).toBe(101);
      const received = once(state.hosts.at(-1)!, "message");
      other.socket.send(Buffer.from("other"));
      expect((await received)[0]).toEqual(Buffer.from("other"));
      expect(other.socket.readyState).toBe(WebSocket.OPEN);
    } finally {
      release();
    }
  },
);
