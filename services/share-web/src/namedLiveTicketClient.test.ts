import { getCookies } from "better-auth/cookies";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createNamedLiveTicketClient } from "./namedLiveTicketClient";
const origin = "https://share.example.test",
  accountCookies = getCookies({ baseURL: origin }),
  cookieName = accountCookies.sessionToken.name;
const limits = {
  maxPendingRequests: 1,
  maxRequestBytes: 2048,
  maxResponseBytes: 5000,
  timeoutMs: 1000,
};
const token = "ab".repeat(32),
  input = { discriminator: "abcdefghijkl", objectId: "object" };
beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(1000);
});
afterEach(() => {
  vi.restoreAllMocks();
});
function request(
  body: unknown = input,
  cookie = `${cookieName}=account-secret; link-secret=not-forwarded`,
) {
  return new Request(`${origin}/api/live/named-ticket`, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { host: "share.example.test", origin, cookie, "content-type": "application/json" },
  });
}
function fixture() {
  const fetchRelay = vi.fn(async (_request: Request) =>
    Response.json({ token, expiresAtMs: 1234 }),
  );
  return {
    fetchRelay,
    mint: createNamedLiveTicketClient({
      relayUrl: "http://relay.test",
      publicOrigin: origin,
      exchangeKey: "x".repeat(32),
      limits,
      fetchRelay,
    }),
  };
}
it("requests a ticket with the account cookie and returns only the parsed token", async () => {
  const f = fixture(),
    result = await f.mint(request());
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ token, expiresAtMs: 1234 });
  const forwarded = f.fetchRelay.mock.calls[0]![0];
  expect(forwarded.url).toBe("http://relay.test/sync/live/named-tickets");
  expect(forwarded.headers.get("cookie")).toBe(`${cookieName}=account-secret`);
  expect(await forwarded.json()).toEqual(input);
});
it("refuses link-only authentication and extra upstream authority data", async () => {
  const f = fixture();
  expect((await f.mint(request(input, "link=only"))).status).toBe(404);
  expect(f.fetchRelay).not.toHaveBeenCalled();
  f.fetchRelay.mockImplementationOnce(async () =>
    Response.json({ token, expiresAtMs: 1234, userId: "untrusted" }),
  );
  expect((await f.mint(request())).status).toBe(404);
});
it("forwards the preference cookie with a session and refuses it alone or repeated account cookies", async () => {
  const f = fixture(),
    preference = `${accountCookies.dontRememberToken.name}=true`;
  expect((await f.mint(request(input, `${cookieName}=account-secret; ${preference}`))).status).toBe(
    200,
  );
  expect(f.fetchRelay.mock.calls[0]![0].headers.get("cookie")).toBe(
    `${cookieName}=account-secret; ${preference}`,
  );
  for (const cookie of [
    preference,
    `${cookieName}=a; ${cookieName}=b`,
    `${cookieName}=a; ${preference}; ${preference}`,
  ]) {
    expect((await f.mint(request(input, cookie))).status).toBe(404);
  }
  expect(f.fetchRelay).toHaveBeenCalledOnce();
});
it.each([
  ["is busy", async () => new Response("busy", { status: 503 })],
  ["limits the account", async () => Response.json({ ok: false }, { status: 429 })],
  ["cannot be reached", () => Promise.reject(new Error("connection refused"))],
])("asks the page to try again when the relay %s", async (_, answer) => {
  const f = fixture();
  f.fetchRelay.mockImplementationOnce(answer);
  const response = await f.mint(request());
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ ok: false, error: "unavailable" });
});
