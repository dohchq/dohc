import { getCookies } from "better-auth/cookies";
import { expect, it, vi } from "vitest";
import { createAccountDevicesClient } from "./accountDevices";

const origin = "https://share.example.test",
  exchangeKey = "account-devices-exchange-key-at-least-32";
const cookieName = getCookies({ baseURL: origin }).sessionToken.name;
const LIST = "/api/account-devices",
  REMOVE = "/api/account-devices/remove";
const device = {
  sessionId: "phone-1",
  createdAtMs: 1,
  client: "dohc-phone (Android)",
  kind: "phone",
  current: false,
};

function client(relay: (request: Request) => Response | Promise<Response>) {
  const forwarded: Request[] = [];
  const fetchRelay = vi.fn(async (input: Request) => {
    forwarded.push(input.clone());
    return relay(input);
  });
  const handle = createAccountDevicesClient({
    relayUrl: "https://relay.test",
    publicOrigin: origin,
    exchangeKey,
    limits: {
      maxPendingRequests: 2,
      maxRequestBytes: 2048,
      maxResponseBytes: 8192,
      timeoutMs: 1000,
    },
    fetchRelay,
  });
  return { forwarded, fetchRelay, handle };
}
function request(path: string, headers: Record<string, string | null> = {}, body?: unknown) {
  const sent = new Headers();
  for (const [name, value] of Object.entries({
    host: "share.example.test",
    origin,
    "sec-fetch-site": "same-origin",
    cookie: `${cookieName}=sam; other=x`,
    ...(body === undefined ? {} : { "content-type": "application/json" }),
    ...headers,
  }))
    if (value !== null) sent.set(name, value);
  return new Request(`${origin}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: sent,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

it("lists the account's devices with only its cookie and this server's key, and drops any other field", async () => {
  const f = client(() =>
    Response.json({
      ok: true,
      accountId: "sam",
      token: "secret-token",
      sessions: [{ ...device, token: "secret-token" }],
    }),
  );
  const response = await f.handle(
    request(LIST, { authorization: "Bearer forged", "x-dohc-relay-exchange-key": "forged" }),
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toEqual({ ok: true, accountId: "sam", sessions: [device] });
  const sent = f.forwarded[0]!;
  expect([sent.method, new URL(sent.url).pathname, await sent.text()]).toEqual([
    "POST",
    "/sync/live/named-account-devices",
    "{}",
  ]);
  expect(sent.headers.get("cookie")).toBe(`${cookieName}=sam`);
  expect(sent.headers.get("origin")).toBe(origin);
  expect(sent.headers.get("x-dohc-relay-exchange-key")).toBe(exchangeKey);
  expect(sent.headers.has("authorization")).toBe(false);
});

it("removes one device, named in the body and never in an address", async () => {
  const f = client(() => Response.json({ ok: true, accountId: "sam", sessionId: "phone-1" }));
  const response = await f.handle(request(REMOVE, {}, { sessionId: "phone-1" }));
  expect(await response.json()).toEqual({ ok: true, accountId: "sam", sessionId: "phone-1" });
  expect(f.forwarded[0]!.url).toBe("https://relay.test/sync/live/named-account-devices/remove");
  expect(await f.forwarded[0]!.json()).toEqual({ sessionId: "phone-1" });
});

it("never takes an answer about another device as this one's removal", async () => {
  const f = client(() => Response.json({ ok: true, accountId: "sam", sessionId: "phone-2" }));
  expect((await f.handle(request(REMOVE, {}, { sessionId: "phone-1" }))).status).toBe(503);
});

it("lists far more sign-ins than one person has", async () => {
  const sessions = Array.from({ length: 1_000 }, (_, index) => ({
    ...device,
    sessionId: `phone-${index}`,
    client: "x".repeat(256),
  }));
  const f = client(() => Response.json({ ok: true, accountId: "sam", sessions }));
  expect((await f.handle(request(LIST))).status).toBe(200);
});

const remove = { sessionId: "phone-1" };
it.each([
  ["another site's read", request(LIST, { "sec-fetch-site": "cross-site" })],
  ["a sibling host's read", request(LIST, { "sec-fetch-site": "same-site" })],
  ["another site's removal", request(REMOVE, { "sec-fetch-site": "cross-site" }, remove)],
  ["a sibling host's removal", request(REMOVE, { "sec-fetch-site": "same-site" }, remove)],
  ["another origin's removal", request(REMOVE, { origin: "https://evil.test" }, remove)],
  ["a removal without an origin", request(REMOVE, { origin: null }, remove)],
  ["a form", request(REMOVE, { "content-type": "text/plain" }, remove)],
  ["a removal by address", request(REMOVE)],
  ["a query", request(`${LIST}?accountId=ben`)],
  ["another host", request(LIST, { host: "apps.example.test" })],
  ["another field", request(REMOVE, {}, { ...remove, accountId: "ben" })],
  ["an impossible ID", request(REMOVE, {}, { sessionId: "../ben" })],
])("refuses %s before the relay", async (_name, input) => {
  const f = client(() => Response.json({}));
  expect((await f.handle(input)).status).toBe(404);
  expect(f.fetchRelay).not.toHaveBeenCalled();
});

it("answers signed out without a cookie, or once the relay says the sign-in ended", async () => {
  const f = client(() => Response.json({ ok: false }, { status: 401 }));
  expect((await f.handle(request(LIST, { cookie: "other=x" }))).status).toBe(401);
  expect(f.fetchRelay).not.toHaveBeenCalled();
  expect((await f.handle(request(LIST))).status).toBe(401);
});

it.each([
  ["a device that isn't there", 404, () => Response.json({}, { status: 404 })],
  ["a busy relay", 503, () => Response.json({}, { status: 503 })],
  ["an answer it can't read", 503, () => Response.json({ ok: true, sessions: [] })],
  [
    "an answer cut short",
    503,
    () => new Response('{"ok":', { headers: { "content-type": "application/json" } }),
  ],
  ["a redirect", 503, () => new Response(null, { status: 302, headers: { location: "/x" } })],
])("passes on %s as %i", async (_name, status, relay) => {
  expect((await client(relay).handle(request(LIST))).status).toBe(status);
});
