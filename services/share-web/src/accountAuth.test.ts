import { getCookies } from "better-auth/cookies";
import { describe, expect, it, vi } from "vitest";
import { createShareWebApplication } from "./server";

const origin = "https://share.example.test";
const accountAuth = { publicOrigin: origin, upstreamUrl: "http://workspace-api:1786" };
const cookies = getCookies({ baseURL: origin });
const sessionCookie = `${cookies.sessionToken.name}=signed-token; Path=/; HttpOnly; Secure; SameSite=Lax`;
const user = { id: "actual-user", name: "Reader" };

function request(operation: string, init: RequestInit = {}): Request {
  const headers = new Headers({
    host: "share.example.test",
    origin,
    "content-type": "application/json",
  });
  for (const [key, value] of new Headers(init.headers)) headers.set(key, value);
  return new Request(`${origin}/api/account/${operation}`, {
    method: operation === "session" ? "GET" : "POST",
    ...(operation !== "session"
      ? {
          body:
            operation === "sign-in"
              ? JSON.stringify({ email: "reader@example.test", password: "password" })
              : "{}",
        }
      : {}),
    ...init,
    headers,
  });
}

function upstreamSignIn(cookie = sessionCookie): Response {
  return Response.json(
    { user: { ...user, email: "reader@example.test" }, token: "secret-body", redirect: false },
    {
      headers: {
        "set-cookie": cookie,
        "set-auth-token": "secret-header",
        "access-control-allow-origin": "*",
      },
    },
  );
}

function handler(fetchAuth: (request: Request) => Promise<Response>) {
  return createShareWebApplication({
    relayUrl: "http://relay:1788",
    publicRelayUrl: "https://relay.example.test",
    publicHosts: new Set(["share.example.test"]),
    accountAuth,
    fetchAuth,
    fetchRelay: async () => {
      throw new Error("account route reached link relay");
    },
  }).handle;
}

describe("browser account transport", () => {
  it("names the browser at sign-in by at most 256 characters of its user agent, and nowhere else", async () => {
    const agents: Array<string | null> = [];
    const serve = handler(async (upstream) => {
      agents.push(upstream.headers.get("user-agent"));
      return upstream.url.endsWith("/get-session") ? Response.json(null) : upstreamSignIn();
    });
    const agent = "Mozilla/5.0 (Windows NT 10.0) Edg/140.0";
    await serve(request("sign-in", { headers: { "user-agent": agent } }));
    await serve(request("sign-in", { headers: { "user-agent": "x".repeat(5_000) } }));
    await serve(request("session", { headers: { "user-agent": agent } }));
    expect(agents).toEqual([agent, "x".repeat(256), null]);
  });

  it("forwards only the verified single client address despite forged browser forwarding headers", async () => {
    const observed: Array<string | null> = [];
    const serve = handler(async (upstream) => {
      observed.push(upstream.headers.get("x-forwarded-for"));
      for (const name of [
        "x-dohc-share-web-client-ip",
        "forwarded",
        "x-real-ip",
        "cf-connecting-ip",
      ]) {
        expect(upstream.headers.has(name)).toBe(false);
      }
      return Response.json(null);
    });
    for (const address of ["198.51.100.23", "198.51.100.24", "2001:db8:abcd::1"]) {
      for (const forged of ["203.0.113.9", "203.0.113.10, 203.0.113.11"]) {
        expect(
          (
            await serve(
              request("session", {
                headers: {
                  "x-dohc-share-web-client-ip": address,
                  "x-forwarded-for": forged,
                  forwarded: "for=203.0.113.9",
                  "x-real-ip": "203.0.113.9",
                  "cf-connecting-ip": "203.0.113.9",
                },
              }),
            )
          ).status,
        ).toBe(200);
      }
    }
    expect(observed).toEqual([
      "198.51.100.23",
      "198.51.100.23",
      "198.51.100.24",
      "198.51.100.24",
      "2001:db8:abcd::1",
      "2001:db8:abcd::1",
    ]);
  });

  it.each(["https://evil.test", "null", `${origin}, https://evil.test`, "", `${origin}/`])(
    "refuses sign-in Origin %j before forwarding",
    async (value) => {
      const fetchAuth = vi.fn(async () => upstreamSignIn());
      const input = request("sign-in", { headers: { origin: value } });
      if (!value) input.headers.delete("origin");
      expect((await handler(fetchAuth)(input)).status).toBe(404);
      expect(fetchAuth).not.toHaveBeenCalled();
    },
  );

  it("refuses wrong Host, cross-site metadata, non-JSON, unknown fields and arbitrary routes", async () => {
    const fetchAuth = vi.fn(async () => upstreamSignIn());
    const serve = handler(fetchAuth);
    for (const input of [
      request("sign-in", { headers: { host: "other.example.test" } }),
      request("sign-in", { headers: { "sec-fetch-site": "cross-site" } }),
      request("sign-in", { headers: { "content-type": "application/x-www-form-urlencoded" } }),
      request("sign-in", {
        body: JSON.stringify({ email: "a", password: "b", callbackURL: "https://evil.test" }),
      }),
      request("sign-in?target=https://evil.test"),
      request("sign-up"),
      request("session", { headers: { origin: "https://evil.test" } }),
      request("sign-out", { method: "GET", body: undefined }),
    ])
      expect((await serve(input)).status).toBe(404);
    expect(fetchAuth).not.toHaveBeenCalled();
  });

  it.each([
    sessionCookie.replace("; Secure", ""),
    `${sessionCookie}; Domain=example.test`,
    sessionCookie.replace("Path=/", "Path=/api/auth"),
    sessionCookie.replace("HttpOnly", "SameParty"),
    sessionCookie.replace("SameSite=Lax", "SameSite=None"),
    sessionCookie.replace(cookies.sessionToken.name, "dohc_link_profile"),
    sessionCookie.replace(cookies.sessionToken.name, "better-auth.session_token"),
  ])("rejects an unsafe upstream cookie without exposing it", async (cookie) => {
    const result = await handler(async () => upstreamSignIn(cookie))(request("sign-in"));
    expect(result.status).toBe(503);
    expect(result.headers.getSetCookie()).toEqual([]);
    expect(await result.json()).toEqual({ ok: false });
  });
});
