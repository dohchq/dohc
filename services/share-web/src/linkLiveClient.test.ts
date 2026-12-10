import { afterEach, expect, it, vi } from "vitest";
import { createLinkLiveClient } from "./linkLiveClient";
import type { LinkBrowserMaterial } from "./server";

const origin = "https://share.example.test",
  exchangeKey = "link-live-exchange-key-at-least-32-bytes";
const discriminator = "abcdefghijkl",
  capabilityToken = "A".repeat(43),
  profileSecret = "B".repeat(43);
const limits = {
  maxPendingRequests: 1,
  maxRequestBytes: 2048,
  maxResponseBytes: 8192,
  timeoutMs: 1000,
};
const browserLimits = {
  provider: {
    frames: {
      receive: {
        maxFrameBytes: 1024,
        maxStateVectorBytes: 4096,
        maxUpdateBytes: 8192,
        maxSyncBytes: 16384,
      },
      maxQueuedBytes: 16384,
      maxQueuedFrames: 64,
      maxControlBytes: 4096,
      maxControlFrames: 8,
      maxAssemblyBytes: 16384,
    },
    maxPendingUpdateBytes: 16384,
    maxPendingUpdates: 8,
    maxDeliveryAttempts: 4,
  },
  maxHttpResponseBytes: 16384,
  maxSocketBufferedBytes: 16384,
  connectTimeoutMs: 2000,
  sendTimeoutMs: 500,
  drainPollMs: 10,
};
const metadata = { discriminator, path: "docs/a.md" };
function request(
  body: unknown = metadata,
  path = "/api/live/link-document",
  headers: Record<string, string> = {},
  signal?: AbortSignal,
) {
  return new Request(`${origin}${path}`, {
    method: "POST",
    body: JSON.stringify(body),
    signal,
    headers: {
      host: "share.example.test",
      origin,
      "content-type": "application/json",
      cookie: "protected=cookie",
      ...headers,
    },
  });
}
function fixture(
  fetchRelay = vi.fn(async (_request: Request) => Response.json({ objectId: "object-a" })),
  {
    holdsSession,
    material = {
      ok: true,
      capabilityToken,
      profileSecret,
      setCookie: null,
      currentCapability: async () => capabilityToken,
    },
  }: { holdsSession?: boolean; material?: LinkBrowserMaterial } = {},
) {
  const resolveMaterial = vi.fn(
    async (_discriminator: string, _cookie: string | null, _signal: AbortSignal) => material,
  );
  return {
    fetchRelay,
    resolveMaterial,
    client: createLinkLiveClient({
      relayUrl: "https://relay.example.test",
      publicOrigin: origin,
      exchangeKey,
      limits,
      browserLimits,
      resolveMaterial,
      fetchRelay,
      ...(holdsSession === undefined ? {} : { holdsSession: () => holdsSession }),
    }),
  };
}
const ticketRequest = () =>
  request({ discriminator, objectId: "object-a" }, "/api/live/link-ticket");
const opaque = [404, '{"ok":false,"error":"not found"}'];
const answered = async (response: Response) => [response.status, await response.text()];
afterEach(() => vi.restoreAllMocks());

it("derives private credentials from the selected cookie and exposes only object identity and limits", async () => {
  const f = fixture(),
    response = await f.client.handle(request());
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ objectId: "object-a", limits: browserLimits });
  expect(f.resolveMaterial).toHaveBeenCalledWith(
    discriminator,
    "protected=cookie",
    expect.any(AbortSignal),
  );
  const sent = f.fetchRelay.mock.calls[0]![0];
  expect(sent.url).toBe("https://relay.example.test/sync/live/link-document");
  expect(sent.headers.get("authorization")).toBe(`LinkCapability ${capabilityToken}`);
  expect(sent.headers.get("x-dohc-link-profile-secret")).toBe(profileSecret);
  expect(sent.headers.get("x-dohc-relay-exchange-key")).toBe(exchangeKey);
  expect(sent.headers.has("cookie")).toBe(false);
  expect(await sent.json()).toEqual(metadata);
});

it.each([
  { origin: "https://attacker.test" },
  { origin: "null" },
  { host: "attacker.test" },
  { "sec-fetch-site": "cross-site" },
  { "content-type": "text/plain" },
] as Record<string, string>[])(
  "refuses cross-origin metadata before resolving cookie authority: %j",
  async (headers) => {
    const f = fixture();
    expect((await f.client.handle(request(metadata, undefined, headers))).status).toBe(404);
    expect(f.resolveMaterial).not.toHaveBeenCalled();
    expect(f.fetchRelay).not.toHaveBeenCalled();
  },
);
it.each([
  { ...metadata, workspaceId: "foreign" },
  { ...metadata, principalId: "owner" },
  { ...metadata, capabilityToken },
  { ...metadata, discriminator: "a".repeat(43) },
  { ...metadata, path: "a.excalidraw" },
])("refuses client authority claims and invalid selectors: %j", async (body) => {
  const f = fixture();
  expect((await f.client.handle(request(body))).status).toBe(404);
  expect(f.fetchRelay).not.toHaveBeenCalled();
});

it.each([
  { objectId: "object-a", capabilityToken },
  { objectId: "object-a", workspaceId: "workspace" },
  { objectId: "" },
])("rejects unexpected private metadata without exposing it: %j", async (value) => {
  const f = fixture(vi.fn(async () => Response.json(value))),
    response = await f.client.handle(request());
  expect(response.status).toBe(404);
  expect(await response.text()).toBe('{"ok":false,"error":"not found"}');
});
it("returns the single-use ticket only after exact relay response validation", async () => {
  const ticket = {
    token: "ab".repeat(32),
    publicPrincipalId: "public-link-a",
    expiresAtMs: Date.now() + 60_000,
  };
  const f = fixture(vi.fn(async () => Response.json(ticket)));
  const response = await f.client.handle(
    request({ discriminator, objectId: "object-a" }, "/api/live/link-ticket"),
  );
  expect(await response.json()).toEqual(ticket);
  expect(f.fetchRelay.mock.calls[0]![0].url).toBe(
    "https://relay.example.test/sync/live/link-tickets",
  );
});

const serverTrouble: [string, () => Promise<Response>][] = [
  [
    "relay unreachable",
    async () => {
      throw new TypeError("fetch failed");
    },
  ],
  ["proxy error page", async () => new Response("<html>Bad gateway</html>", { status: 502 })],
  [
    "relay failure without a code",
    async () => Response.json({ ok: false, error: "private detail" }, { status: 500 }),
  ],
];

it("stops a viewer whose link has ended", async () => {
  const f = fixture(undefined, { holdsSession: true, material: { ok: false, status: 404 } });
  expect(await answered(await f.client.handle(ticketRequest()))).toEqual(opaque);
  expect(f.fetchRelay).not.toHaveBeenCalled();
});

it("gives anyone without a session and every agent the same 404 in each server state", async () => {
  for (const [, relay] of serverTrouble) {
    const stranger = fixture(vi.fn(relay), {
      holdsSession: false,
      material: { ok: false, status: 404 },
    });
    expect(await answered(await stranger.client.handle(ticketRequest()))).toEqual(opaque);
    const agent = fixture(vi.fn(relay), { holdsSession: false }).client.agent({
      accessToken: "C".repeat(43),
      resource: `${origin}/mcp/s/${"A".repeat(43)}`,
    });
    expect(await answered(await agent.ticket("object-a", AbortSignal.timeout(1000)))).toEqual(
      opaque,
    );
  }
});

// Proves: a viewer gets the relay's early state as the bytes it sent, with its object and cursor, and no state as an
// empty 204. A relay refusal passes through as it does for the note's own route.

// Proves: share-web forwards no state larger than the browser's opening sync, none without its object or cursor, and
// no JSON answer as state. Each is no state, so a viewer's page opens the note at once instead of trying again.
