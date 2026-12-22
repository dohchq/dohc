import { getCookies } from "better-auth/cookies";
import { expect, it, vi } from "vitest";
import { createMemberLiveClient } from "./memberLiveClient";

// A member's browser opens a page for editing through share-web: only the
// account cookie and the grant reach the relay, and a host's refusal keeps
// its code so the page can say why.

const origin = "https://share.example.test",
  exchangeKey = "member-live-exchange-key-at-least-32-chars";
const cookieName = getCookies({ baseURL: origin }).sessionToken.name;
const limits = {
  maxPendingRequests: 2,
  maxRequestBytes: 4096,
  maxResponseBytes: 16384,
  timeoutMs: 1000,
};
const editorLimits = { provider: { frames: {} } };
const admitted = {
  kind: "named",
  userId: "sam",
  workspaceId: "named:grant-1",
  shareId: "share-1",
  grantId: "grant-1",
  objectId: "object-1",
  path: "trip/plan.md",
  discriminator: "abcdefghijkl",
  expiresAtMs: Date.now() + 60_000,
  ticket: { token: "ab".repeat(32), expiresAtMs: Date.now() + 60_000 },
  editorLimits,
};

function client(answer: (request: Request) => Response) {
  const fetchRelay = vi.fn(async (request: Request) => answer(request));
  return {
    fetchRelay,
    handle: createMemberLiveClient({
      relayUrl: "https://relay.test",
      publicOrigin: origin,
      exchangeKey,
      limits,
      fetchRelay,
    }),
  };
}

function open(
  route: "open" | "ready" | "owner" = "open",
  headers: Record<string, string> = {},
  body: unknown = route === "owner"
    ? { workspaceId: "ws-1", path: "trip/plan.md" }
    : { grantId: "grant-1", path: "trip/plan.md" },
) {
  return new Request(`${origin}/api/live/${route === "owner" ? "owner-open" : `member-${route}`}`, {
    method: "POST",
    body: JSON.stringify(body),
    headers: {
      host: "share.example.test",
      origin,
      "content-type": "application/json",
      cookie: `${cookieName}=sam; other=secret`,
      ...headers,
    },
  });
}

it("opens a page with the account cookie, and gives the browser only its session, ticket and document", async () => {
  const c = client(() => Response.json(admitted));
  const response = await c.handle(open());
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    discriminator: "abcdefghijkl",
    objectId: "object-1",
    userId: "sam",
    token: "ab".repeat(32),
    limits: editorLimits,
  });
  const sent = c.fetchRelay.mock.calls[0]![0];
  expect(new URL(sent.url).pathname).toBe("/sync/live/member-open");
  expect(sent.headers.get("cookie")).toBe(`${cookieName}=sam`);
  expect(sent.headers.get("origin")).toBe(origin);
  expect(sent.headers.get("x-dohc-relay-exchange-key")).toBe(exchangeKey);
  expect(sent.headers.has("authorization")).toBe(false);
  expect(await sent.json()).toEqual({ grantId: "grant-1", path: "trip/plan.md" });
});

it.each([
  ["a signed-out browser", { cookie: "other=secret" }, undefined],
  ["another site", { origin: "https://elsewhere.test" }, undefined],
  ["a cross-site request", { "sec-fetch-site": "cross-site" }, undefined],
  ["a share instead of a grant", {}, { shareId: "share-1", path: "trip/plan.md" }],
  ["a file that is not a page", {}, { grantId: "grant-1", path: "trip/photo.png" }],
] as const)("refuses %s before reaching the relay", async (_, headers, body) => {
  const c = client(() => Response.json(admitted));
  expect((await c.handle(open("open", headers, body))).status).toBe(404);
  expect(c.fetchRelay).not.toHaveBeenCalled();
});

// The workspace's owner opens a page as their phone does: the relay's page open answers with a ticket for the owner's socket.
const ownerReady = {
  ok: true,
  result: {
    status: "ready",
    objectId: "object-1",
    lineageClaimId: "c".repeat(64),
    ticket: "ab".repeat(32),
    expiresAtMs: Date.now() + 60_000,
    editorLimits,
  },
};

it("opens the owner's page through the relay's page open with only the cookie, origin and exchange key", async () => {
  const c = client(() => Response.json(ownerReady));
  const response = await c.handle(open("owner"));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    objectId: "object-1",
    lineageClaimId: "c".repeat(64),
    token: "ab".repeat(32),
    limits: editorLimits,
  });
  const sent = c.fetchRelay.mock.calls[0]![0];
  expect(sent.method).toBe("POST");
  expect(new URL(sent.url).pathname).toBe("/sync/ws-1/ops/openPage");
  expect(sent.headers.get("cookie")).toBe(`${cookieName}=sam`);
  expect(sent.headers.get("origin")).toBe(origin);
  expect(sent.headers.get("x-dohc-relay-exchange-key")).toBe(exchangeKey);
  expect(sent.headers.has("authorization")).toBe(false);
  expect(await sent.json()).toEqual({ path: "trip/plan.md" });
  // The relay opens every page the viewer offers, a .markdown file's too.
  await c.handle(open("owner", {}, { workspaceId: "ws-1", path: "trip/plan.markdown" }));
  expect(await c.fetchRelay.mock.calls[1]![0].json()).toEqual({ path: "trip/plan.markdown" });
});

it("asks the relay for exactly the page a canvas shows", async () => {
  const c = client(() => Response.json(ownerReady));
  const page = { workspaceId: "ws-1", path: "trip/plan.md", expectedObjectId: "object-1" };
  expect((await c.handle(open("owner", {}, page))).status).toBe(200);
  expect(await c.fetchRelay.mock.calls[0]![0].json()).toEqual({
    path: "trip/plan.md",
    expectedObjectId: "object-1",
  });
  for (const body of [
    { ...page, expectedObjectId: 7 },
    { ...page, expectedObjectId: "" },
    // A member's open names no page but its path.
    { grantId: "grant-1", path: "trip/plan.md", expectedObjectId: "object-1" },
  ])
    expect((await c.handle(open("grantId" in body ? "open" : "owner", {}, body))).status).toBe(404);
  expect(c.fetchRelay).toHaveBeenCalledTimes(1);
});

it.each([
  ["a signed-out browser", { cookie: "other=secret" }, undefined],
  ["another site", { origin: "https://elsewhere.test" }, undefined],
  ["a cross-site request", { "sec-fetch-site": "cross-site" }, undefined],
  ["another host", { host: "elsewhere.test" }, undefined],
  ["a form post", { "content-type": "text/plain" }, undefined],
  ["a grant beside the workspace", {}, { workspaceId: "ws-1", grantId: "grant-1", path: "a.md" }],
  ["a file that is not a page", {}, { workspaceId: "ws-1", path: "trip/photo.png" }],
] as const)(
  "refuses the owner's open from %s before reaching the relay",
  async (_, headers, body) => {
    const c = client(() => Response.json(ownerReady));
    expect((await c.handle(open("owner", headers, body))).status).toBe(404);
    expect(c.fetchRelay).not.toHaveBeenCalled();
  },
);
