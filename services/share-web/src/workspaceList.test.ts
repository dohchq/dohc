import { getCookies } from "better-auth/cookies";
import { expect, it, vi } from "vitest";
import { createWorkspaceListClient } from "./workspaceList";

const origin = "https://share.example.test",
  exchangeKey = "workspace-list-exchange-key-at-least-32";
const cookieName = getCookies({ baseURL: origin }).sessionToken.name;
const limits = {
  maxPendingRequests: 2,
  maxRequestBytes: 2048,
  maxResponseBytes: 8192,
  timeoutMs: 1000,
};

function client(relay: (request: Request) => Response | Promise<Response>) {
  const forwarded: Request[] = [];
  const fetchRelay = vi.fn(async (input: Request) => {
    forwarded.push(input.clone());
    return relay(input);
  });
  return {
    forwarded,
    fetchRelay,
    list: createWorkspaceListClient({
      relayUrl: "https://relay.test",
      publicOrigin: origin,
      exchangeKey,
      limits,
      fetchRelay,
    }),
  };
}
function request(path = "/api/workspaces", headers: Record<string, string> = {}, method = "GET") {
  return new Request(`${origin}${path}`, {
    method,
    headers: {
      host: "share.example.test",
      origin,
      cookie: `${cookieName}=sam; other=x`,
      ...headers,
    },
  });
}

it("lists only the account's own workspaces, with the account cookie and exchange key", async () => {
  const f = client(() =>
    Response.json({
      ok: true,
      owned: [{ workspaceId: "ws-1", name: "Home" }],
      joined: [{ grantId: "g-1", name: "Community" }],
    }),
  );
  const input = request();
  input.headers.set("authorization", "Bearer forged");
  input.headers.set("x-dohc-relay-exchange-key", "forged");
  const response = await f.list(input);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    ok: true,
    owned: [{ workspaceId: "ws-1", name: "Home" }],
    // An already open page from before membership ended still reads this.
    joined: [],
  });
  const sent = f.forwarded[0]!;
  expect(new URL(sent.url).pathname).toBe("/sync/members/workspaces");
  expect(sent.headers.get("cookie")).toBe(`${cookieName}=sam`);
  expect(sent.headers.get("x-dohc-relay-exchange-key")).toBe(exchangeKey);
  expect(sent.headers.has("authorization")).toBe(false);
});

it("answers signed out without asking the relay when no account cookie came", async () => {
  const f = client(() => Response.json({}));
  const response = await f.list(request(undefined, { cookie: "other=x" }));
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ ok: false, code: "signed_out" });
  expect(f.fetchRelay).not.toHaveBeenCalled();
});

it.each([
  ["a cross-site fetch", request(undefined, { "sec-fetch-site": "cross-site" })],
  ["a query", request("/api/workspaces?x=1")],
  ["a POST", request(undefined, {}, "POST")],
  ["the retired join path", request("/api/members/join")],
])("refuses %s before the relay", async (_name, input) => {
  const f = client(() => Response.json({}));
  expect((await f.list(input)).status).toBe(404);
  expect(f.fetchRelay).not.toHaveBeenCalled();
});
