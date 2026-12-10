import { selfHostLiveProfile } from "../../sync-relay/src/selfHostLiveProfile";
import {
  LIVE_CONNECTION_LIMIT_CLOSE_CODE,
  createLiveBufferBudget,
} from "@dohc/live-session-contract/live-connection";
import { createServer, type IncomingMessage } from "node:http";
import { connect, type Socket } from "node:net";
import { Duplex } from "node:stream";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { WebSocket, WebSocketServer } from "ws";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getCookies } from "better-auth/cookies";
import { parseHostEpoch } from "@dohc/live-session-contract/host-control";
import { decodeLiveFrame, encodeLiveFrame } from "@dohc/live-session-contract/live-frame";
import {
  createLiveGateway,
  type LiveGatewayHostReceiveOptions,
  type LiveGatewayHostRoute,
  type LiveGatewayLimits,
  type LiveGatewayOptions,
} from "./liveGateway.js";
import { openLiveSocket } from "./linkLiveClient.js";
import { createNamedLiveRelayRoute } from "./namedLiveRelayRoute.js";
import { createNamedLiveBrowserResolver } from "../../sync-relay/src/namedLiveBrowserAuth.js";
import { createLiveTickets } from "../../sync-relay/src/liveTickets.js";
import { createLiveHostReports } from "../../sync-relay/src/namedLiveHostReports.js";
import {
  createNamedFrameChanges,
  type NamedFrameNativeHost,
} from "../../sync-relay/src/namedLiveFrameHost.js";
import {
  fixture as ticketFixture,
  scope,
  binding,
  host,
  key,
  audience,
} from "../../sync-relay/src/liveTickets.test-helper.js";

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
beforeAll(() => {
  console.info(`NAMED_GATEWAY_TEST_PID=${process.pid}`);
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
});

async function fixture(
  overrides: Partial<LiveGatewayOptions> = {},
  onUpgrade?: (socket: Duplex) => void,
) {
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
  const hostTransports: Duplex[] = [];
  hostHttp.on("upgrade", (_request, socket: Duplex) => hostTransports.push(socket));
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
    onUpgrade?.(socket);
    completions.push(gateway.handleUpgrade(request, socket, head));
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const port = (http.address() as { port: number }).port;

  function browser(options: { token?: string; cookie?: string; session?: string } = {}) {
    const socket = new WebSocket(
      `ws://127.0.0.1:${port}/api/live?session=${options.session ?? discriminator}`,
      ["dohc-live-v1", `dohc-live-ticket.${options.token ?? token}`],
      {
        headers: { host: "share.example.test", origin, cookie: options.cookie ?? "account=alice" },
        perMessageDeflate: false,
        autoPong: false,
      },
    );
    sockets.push(socket);
    const messages: Buffer[] = [];
    socket.on("message", (bytes) => messages.push(Buffer.from(bytes as Buffer)));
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
    return { socket, status, messages, closed };
  }
  async function raw(
    headers: string[],
    handshake = { key: "dGhlIHNhbXBsZSBub25jZQ==", version: "13" },
  ) {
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
        `Sec-WebSocket-Key: ${handshake.key}`,
        `Sec-WebSocket-Version: ${handshake.version}`,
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
    hostTransports,
    makeRoute,
    receiveOptions,
    invalidated,
    completions,
    hostUrl: `http://127.0.0.1:${hostPort}`,
  };
}

describe("private named live gateway", () => {
  it.each(
    [
      ["Host: share.example.test"],
      ["Host: share.example.test", "Origin: https://evil.example.test"],
      ["Host: share.example.test", `Origin: ${origin}`, `Origin: ${origin}`],
      ["Host: evil.example.test", `Origin: ${origin}`],
      ["Host: share.example.test", "Host: share.example.test", `Origin: ${origin}`],
      ["Host: share.example.test", `Origin: ${origin}, ${origin}`],
    ].map((headers) => ({ headers })),
  )(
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
      expect(state.open).not.toHaveBeenCalled();
    },
  );

  it("upgrades once, echoes only the version, and forwards real frames unchanged in both directions", async () => {
    const state = await fixture();
    const client = state.browser();
    expect(await client.status).toBe(101);
    expect(client.socket.protocol).toBe("dohc-live-v1");
    expect(state.open).toHaveBeenCalledWith(
      expect.objectContaining({ discriminator, ticketToken: token, request: expect.anything() }),
      expect.any(AbortSignal),
      state.receiveOptions,
    );
    const receivePolicy = {
      maxFrameBytes: 2048,
      maxStateVectorBytes: 512,
      maxUpdateBytes: 1024,
      maxSyncBytes: 2048,
    };
    const hello = encodeLiveFrame({ kind: "hello", receivePolicy }, 2048);
    const received = once(state.hosts[0]!, "message");
    client.socket.send(hello);
    expect(Buffer.from((await received)[0])).toEqual(Buffer.from(hello));
    const welcome = encodeLiveFrame(
      { kind: "welcome", hostEpoch: parseHostEpoch(1), receivePolicy },
      2048,
    );
    const returned = once(client.socket, "message");
    state.hosts[0]!.send(welcome);
    expect(Buffer.from((await returned)[0])).toEqual(Buffer.from(welcome));
  });

  it("does not manufacture success while the host holds an update for durable application", async () => {
    const state = await fixture();
    const client = state.browser();
    expect(await client.status).toBe(101);
    const digest = createHash("sha256").update("update").digest("hex");
    const frame = encodeLiveFrame(
      {
        kind: "begin",
        purpose: "submit-update",
        transferId: 1,
        totalBytes: 6,
        digest,
        deliveryId: "delivery",
      },
      2048,
    );
    const received = once(state.hosts[0]!, "message");
    client.socket.send(frame);
    expect(Buffer.from((await received)[0])).toEqual(Buffer.from(frame));
    expect(client.messages).toEqual([]);
    const ack = {
      deliveryId: "delivery",
      updateDigest: digest,
      journalCursor: 17,
      acceptingHostEpoch: parseHostEpoch(1),
      localYDocSequence: 9,
      applicationReplayed: false,
    };
    const applied = once(client.socket, "message");
    state.hosts[0]!.send(encodeLiveFrame({ kind: "result", result: "success", ack }, 2048));
    expect(decodeLiveFrame((await applied)[0], 2048)).toEqual({
      kind: "result",
      result: "success",
      ack,
    });
  });

  it.each(["invalidated", "unpaused"])(
    "refuses and closes a %s host route before 101",
    async (changed) => {
      const state = await fixture();
      state.open.mockImplementation(async (_input, _signal, receive) => {
        const route = await state.makeRoute(receive);
        if (changed === "invalidated") state.invalidated.abort();
        if (changed === "unpaused") route.socket.resume();
        return route;
      });
      expect(await state.browser().status).toBe(404);
      await Promise.all(state.completions);
      expect(state.hosts).toHaveLength(1);
    },
  );

  it.each([
    { key: "invalid", version: "13" },
    { key: "dGhlIHNhbXBsZSBub25jZQ==", version: "7" },
  ])(
    "flushes an invalid WebSocket handshake refusal and releases the host and reservation: $version/$key",
    async (handshake) => {
      let destroyedBeforeFlush = false;
      const state = await fixture(
        {
          limits: {
            ...limits,
            maxConnections: 1,
            maxConnectionsPerWorkspace: 96,
            reservedOwnerConnections: 0,
            maxConnectionsPerSession: 1,
          },
        },
        (socket) => {
          const destroy = socket.destroy.bind(socket);
          vi.spyOn(socket, "destroy").mockImplementation((error) => {
            if (socket.writableEnded && !socket.writableFinished) destroyedBeforeFlush = true;
            return destroy(error);
          });
        },
      );
      const response = await state.raw(
        [
          "Host: share.example.test",
          `Origin: ${origin}`,
          `Sec-WebSocket-Protocol: dohc-live-v1, dohc-live-ticket.${token}`,
        ],
        handshake,
      );
      await Promise.all(state.completions);
      expect(state.open).toHaveBeenCalledTimes(1);
      const route = (await state.open.mock.results[0]!.value)!;
      if (route.socket.readyState !== WebSocket.CLOSED) await once(route.socket, "close");
      expect(route.socket.readyState).toBe(WebSocket.CLOSED);
      expect(await state.browser().status).toBe(101);
      expect(response).toBe(
        "HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
      );
      expect(destroyedBeforeFlush).toBe(false);
    },
  );

  it.each([
    { name: "Blob", payload: new Blob(["unexpected"]) },
    { name: "ArrayBuffer", payload: new ArrayBuffer(1) },
    { name: "fragments", payload: [Buffer.from("unexpected")] },
  ])("contains an unexpected $name payload after admission", async ({ payload }) => {
    const state = await fixture();
    const client = state.browser();
    expect(await client.status).toBe(101);
    const route = (await state.open.mock.results[0]!.value)!;
    const closed = once(client.socket, "close");
    expect(() => route.socket.emit("message", payload, true)).not.toThrow();
    expect(route.socket.readyState).not.toBe(WebSocket.OPEN);
    await closed;
    expect(client.messages).toEqual([]);
  });

  it("closes both directions on host invalidation without acknowledging", async () => {
    const state = await fixture();
    const client = state.browser();
    expect(await client.status).toBe(101);
    const closed = once(client.socket, "close");
    const hostClosed = once(state.hosts[0]!, "close");
    state.invalidated.abort();
    await Promise.all([closed, hostClosed]);
    expect(client.messages).toEqual([]);
  });

  // The gateway pings both legs every half idle period: 200 ms here, so ten pings
  // (one session re-check) take about 2 s.
  const keepaliveLimits = { ...limits, idleTimeoutMs: 400 };
  function answer(peer: WebSocket, rounds = Infinity) {
    let seen = 0;
    peer.on("ping", (data) => {
      if (++seen <= rounds) peer.pong(data);
    });
    return () => seen;
  }

  it.each([
    ["signed out", null],
    ["now under another grant", { ...session, grantId: "other" }],
    ["still waiting at the next check", "never"],
  ] as const)(
    "closes an answering editor when its session re-check finds it %s",
    async (_case, current) => {
      const state = await fixture({ limits: keepaliveLimits });
      const client = state.browser();
      expect(await client.status).toBe(101);
      if (current === "never") state.resolve.mockReturnValue(new Promise(() => {}));
      else state.resolve.mockResolvedValue(current);
      const hostPeer = state.hosts[0]!,
        hostClosed = once(hostPeer, "close");
      answer(client.socket);
      const hostPings = answer(hostPeer);
      await Promise.all([client.closed, hostClosed]);
      expect(state.resolve).toHaveBeenCalledTimes(2);
      expect(hostPings()).toBeGreaterThanOrEqual(current === "never" ? 19 : 9);
    },
  );

  it("composes actual named authentication, durable one-use tickets, and current host reports", async () => {
    const stored = await ticketFixture();
    cleanups.push(() => stored.close());
    // Native sync is outside this gateway; the capture only reports the authenticated registration.
    const native: NamedFrameNativeHost = {
      workspace: "native-handle",
      registrationId: 1,
      binding,
      coordinate: host,
      invalidated: new AbortController().signal,
      changes: createNamedFrameChanges(1),
      deadlineMs: 1000,
      nextRequestId: () => 1,
      drain: async () => undefined,
      client: {
        openLiveAppliedSync: async () => {
          throw new Error("Native sync is not part of this test.");
        },
        readNextLiveApplied: async () => null,
        readLiveApplicationAck: async () => null,
      },
    };
    const captureNative = vi.fn(async () => native);
    const tickets = createLiveTickets({
      storage: stored.storage,
      audience,
      key,
      hostReports: createLiveHostReports({ storage: stored.storage, captureNative }),
    });
    const minted = await tickets.mint({ objectId: binding.objectId }, scope);
    expect(minted).not.toBeNull();
    expect(captureNative).toHaveBeenCalledOnce();
    const resolveNamed = createNamedLiveBrowserResolver({
      storage: stored.storage,
      resolveActor: async (request, workspaceId) => ({
        workspaceId,
        userId: request.headers.get("cookie") === "account=alice" ? scope.userId : "other-account",
      }),
    });
    const redeem = vi.fn((value: string) => tickets.redeem(value, scope));
    // Trusted fixture scope is explicit. This does not implement a public
    // discriminator-to-named-scope mapping or real account sign-in service.
    const state = await fixture({
      resolveSession: (request: IncomingMessage) =>
        resolveNamed(
          new Request(`${origin}/api/live`, {
            headers: { cookie: request.headers.cookie ?? "" },
          }),
          scope,
        ),
    });
    state.open.mockImplementation(async (input, _signal, receive) => {
      const redeemed = await redeem(input.ticketToken);
      return redeemed ? state.makeRoute(receive) : null;
    });
    expect(await state.browser({ token: minted!.token, cookie: "account=bob" }).status).toBe(404);
    expect(redeem).not.toHaveBeenCalled();
    const attempts = [
      state.browser({ token: minted!.token }),
      state.browser({ token: minted!.token }),
    ];
    expect((await Promise.all(attempts.map((attempt) => attempt.status))).sort()).toEqual([
      101, 404,
    ]);
    expect(state.open).toHaveBeenCalledTimes(2);
    expect(redeem).toHaveBeenCalledTimes(2);
  });
});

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

it.each(["principal", "share"])(
  "contains production gateway %s byte pressure and leaves another workspace connected",
  async (scope) => {
    const profile = selfHostLiveProfile(),
      budget = createLiveBufferBudget(profile.gateway.maxBufferedBytes);
    const state = await fixture({ limits: profile.gateway, bufferBudget: budget });
    const browser = state.browser();
    expect(await browser.status).toBe(101);
    const size =
      scope === "principal"
        ? profile.gateway.maxBufferedBytesPerPrincipal
        : profile.gateway.maxBufferedBytesPerShare;
    const key = JSON.stringify(
      scope === "principal"
        ? ["principal", "named", session.userId]
        : ["share", session.workspaceId, session.shareId],
    );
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

const accountCookie = `${getCookies({ baseURL: origin }).sessionToken.name}=account-secret`;
const relayAdapters: [string, (relayUrl: string) => LiveGatewayOptions["openHostRoute"]][] = [
  [
    "named",
    (relayUrl) =>
      createNamedLiveRelayRoute({
        relayUrl,
        publicOrigin: origin,
        exchangeKey: "x".repeat(32),
        handshakeTimeoutMs: 10_000,
      }),
  ],
  [
    "owner's browser",
    (relayUrl) =>
      createNamedLiveRelayRoute({
        relayUrl,
        publicOrigin: origin,
        exchangeKey: "x".repeat(32),
        handshakeTimeoutMs: 10_000,
        owner: true,
      }),
  ],
  [
    "link",
    (relayUrl) => (input, signal, receive) =>
      openLiveSocket(
        new URL("/sync/live/link", relayUrl),
        input.ticketToken,
        {},
        10_000,
        signal,
        receive,
      ),
  ],
];

it.each(relayAdapters)(
  "forwards the relay's old-format close through the %s route with its code and reason",
  async (_route, adapter) => {
    const state = await fixture();
    state.open.mockImplementation(adapter(state.hostUrl));
    const client = state.browser({ cookie: accountCookie });
    expect(await client.status).toBe(101);
    state.hosts[0]!.close(1013, "note_format_old");
    expect(await client.closed).toEqual([1013, "note_format_old"]);
  },
);
