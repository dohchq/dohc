import { afterEach, expect, it, vi } from "vitest";
import { createLinkLiveClient } from "./linkLiveClient";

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
function request(body: unknown = metadata, headers: Record<string, string> = {}) {
  return new Request(`${origin}/api/live/link-document`, {
    method: "POST",
    body: JSON.stringify(body),
    headers: {
      host: "share.example.test",
      origin,
      "content-type": "application/json",
      cookie: "protected=cookie",
      ...headers,
    },
  });
}
function fixture() {
  const fetchRelay = vi.fn(async (_request: Request) => Response.json({ objectId: "object-a" }));
  const resolveMaterial = vi.fn(
    async (_discriminator: string, _cookie: string | null, _signal: AbortSignal) => ({
      ok: true as const,
      capabilityToken,
      profileSecret,
      setCookie: null,
      currentCapability: async () => capabilityToken,
    }),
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
    }),
  };
}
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

it.each([{ origin: "https://attacker.test" }, { "sec-fetch-site": "cross-site" }] as Record<
  string,
  string
>[])("refuses cross-origin metadata before resolving cookie authority: %j", async (headers) => {
  const f = fixture();
  expect((await f.client.handle(request(metadata, headers))).status).toBe(404);
  expect(f.resolveMaterial).not.toHaveBeenCalled();
  expect(f.fetchRelay).not.toHaveBeenCalled();
});
it.each([{ ...metadata, principalId: "owner" }])(
  "refuses client authority claims and invalid selectors: %j",
  async (body) => {
    const f = fixture();
    expect((await f.client.handle(request(body))).status).toBe(404);
    expect(f.fetchRelay).not.toHaveBeenCalled();
  },
);
