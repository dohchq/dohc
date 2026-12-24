import { getCookies } from "better-auth/cookies";
import { expect, it, vi } from "vitest";
import { createWorkspaceSearchClient } from "./workspaceSearch";

const origin = "https://share.example.test",
  exchangeKey = "workspace-search-exchange-key-at-least-32";
const cookieName = getCookies({ baseURL: origin }).sessionToken.name;
const answer = {
  ok: true,
  userId: "ana",
  workspaceId: "home-1",
  result: {
    status: "ready",
    results: [{ path: "trip/plan.md", title: "Plan", snippet: "Leave at nine." }],
    indexBuilding: false,
    truncated: false,
    complete: true,
  },
};

function client(relay: (request: Request) => Response | Promise<Response>) {
  const forwarded: Request[] = [];
  return {
    forwarded,
    search: createWorkspaceSearchClient({
      relayUrl: "https://relay.test",
      publicOrigin: origin,
      exchangeKey,
      limits: {
        maxPendingRequests: 1,
        maxRequestBytes: 2048,
        maxResponseBytes: 8192,
        timeoutMs: 1000,
      },
      fetchRelay: async (input) => {
        forwarded.push(input.clone());
        return relay(input);
      },
    }),
  };
}
function request(
  headers: Record<string, string> = {},
  body: unknown = { workspaceId: "home-1", query: "plan" },
  path = "/api/workspaces/search",
) {
  return new Request(`${origin}${path}`, {
    method: "POST",
    headers: {
      host: "share.example.test",
      origin,
      cookie: `${cookieName}=ana; other=x`,
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

it("forwards only the query, the account cookie and this server's key", async () => {
  const f = client(() => Response.json(answer));
  const response = await f.search(
    request(
      { authorization: "Bearer forged", "x-dohc-relay-exchange-key": "forged" },
      {
        workspaceId: "home-1",
        query: "plan",
        limit: 50,
        userId: "sam",
      },
    ),
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toEqual(answer);
  const sent = f.forwarded[0]!;
  expect(new URL(sent.url).pathname).toBe("/sync/home-1/ops/searchWorkspace");
  expect(await sent.json()).toEqual({ query: "plan" });
  expect(sent.headers.get("cookie")).toBe(`${cookieName}=ana`);
  expect(sent.headers.get("origin")).toBe(origin);
  expect(sent.headers.get("x-dohc-relay-exchange-key")).toBe(exchangeKey);
  expect(sent.headers.has("authorization")).toBe(false);
});

it.each([
  ["no account cookie", request({ cookie: "other=x" }), 401],
  ["another site", request({ "sec-fetch-site": "cross-site" }), 404],
  ["another origin", request({ origin: "https://elsewhere.test" }), 404],
  ["a query string", request({}, undefined, "/api/workspaces/search?x=1"), 404],
  ["a body that isn't JSON", request({ "content-type": "text/plain" }), 404],
  ["no home", request({}, { query: "plan" }), 404],
  ["a home that leaves its path", request({}, { workspaceId: "../x", query: "plan" }), 404],
  ["no query", request({}, { workspaceId: "home-1" }), 404],
])("refuses %s before the relay", async (_name, input, status) => {
  const f = client(() => Response.json(answer));
  expect((await f.search(input)).status).toBe(status);
  expect(f.forwarded).toEqual([]);
});

// A search that did not happen must never read as one that matched nothing.
it.each([
  ["a busy relay", () => new Response(null, { status: 503 })],
  ["a relay asked too often", () => new Response(null, { status: 429 })],
  ["a refused query", () => Response.json({ ok: false }, { status: 400 })],
  ["a redirect", () => new Response(null, { status: 302, headers: { location: "/x" } })],
  ["an unreadable answer", () => new Response("<html>", { status: 200 })],
  ["an answer of another shape", () => Response.json({ ok: true, results: [] })],
  [
    "a relay that can't be reached",
    () => {
      throw new Error("offline");
    },
  ],
])("answers unavailable for %s", async (_name, relay) => {
  const response = await client(relay).search(request());
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ ok: false, code: "unavailable" });
});

it("passes on that the server is still preparing the home", async () => {
  const preparing = { ...answer, result: { status: "preparing" } };
  const response = await client(() => Response.json(preparing)).search(request());
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(preparing);
});

it("passes the relay's refusal on, and says it is busy when full", async () => {
  expect((await client(() => new Response(null, { status: 404 })).search(request())).status).toBe(
    404,
  );
  let release!: (response: Response) => void;
  const f = client(() => new Promise<Response>((resolve) => (release = resolve)));
  const first = f.search(request());
  await vi.waitFor(() => expect(f.forwarded).toHaveLength(1));
  expect((await f.search(request())).status).toBe(503);
  release(Response.json(answer));
  expect((await first).status).toBe(200);
});

it("outlasts the relay's own 12 second limit, whatever this server's usual limit is", async () => {
  vi.useFakeTimers();
  try {
    const f = client(
      () =>
        new Promise<Response>((resolve) =>
          setTimeout(() => resolve(Response.json(answer)), 12_500),
        ),
    );
    const response = f.search(request());
    await vi.advanceTimersByTimeAsync(12_600);
    expect((await response).status).toBe(200);
  } finally {
    vi.useRealTimers();
  }
});
