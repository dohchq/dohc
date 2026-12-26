import { afterEach, expect, it, vi } from "vitest";
import { createShareWebApplication } from "./server";

const build = vi.hoisted(() => ({ compiled: 1, accepted: { min: 1, max: 1 } }));
vi.mock("@dohc/workspace-contracts/relay-values", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@dohc/workspace-contracts/relay-values")>();
  return {
    ...actual,
    get SHARE_WEB_API_VERSION() {
      return build.compiled;
    },
  };
});
vi.mock("./apiVersion", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./apiVersion")>();
  return {
    ...actual,
    get SHARE_WEB_API_VERSIONS() {
      return build.accepted;
    },
  };
});
const release = (compiled: number, min: number) => {
  build.compiled = compiled;
  build.accepted = { min, max: compiled };
};
afterEach(() => release(1, 1));

const host = "share.example.com",
  origin = "https://" + host;
const header = "x-dohc-share-web-api-version";
const versionHeader = (version: string | undefined): Record<string, string> =>
  version === undefined ? {} : { [header]: version };
const secret = "A".repeat(43),
  capability = "B".repeat(43),
  accessToken = "C".repeat(43),
  mcpPath = "/mcp/s/" + secret;
const routes = [
  ["POST", "/api/exchange"],
  ["POST", "/api/view/collection-writes"],
  ["GET", "/api/workspaces"],
  ["GET", "/api/named-chat/messages"],
  ["POST", "/api/named-chat/wakes"],
  ["GET", `/api/view/blob/${"a".repeat(64)}`],
  ["POST", mcpPath],
];
function fixture() {
  const calls: Request[] = [];
  let revoked = false;
  const relay = vi.fn(async (request: Request) => {
    calls.push(request);
    const path = new URL(request.url).pathname;
    if (path === "/sync/link-exchange")
      return Response.json({
        ok: true,
        grantId: "grant-a",
        capabilityToken: capability,
        capabilityExpiresAtMs: Date.now() + 2_700_000,
      });
    if (revoked) return new Response(null, { status: 404 });
    if (path === "/sync/link/share")
      return Response.json({
        ok: true,
        access: "view",
        effectiveSelector: { versionId: null, paths: [], access: "view" },
      });
    if (path === "/sync/link/log")
      return Response.json({ ok: true, ops: [], nextCursor: 7, hasMore: false, epochLogFloor: 0 });
    if (path === "/sync/link/current") return Response.json({ ok: true, files: [] });
    if (path === "/sync/link/chat/channels") return new Response(null, { status: 404 });
    return Response.json({ ok: true });
  });
  const app = createShareWebApplication({
    relayUrl: "https://relay.test",
    publicRelayUrl: "https://relay.test",
    publicHosts: new Set([host]),
    relayExchangeKey: "exchange-key-at-least-thirty-two-bytes",
    fetchRelay: relay,
    appLaunch: { viewerOrigin: origin, appDomain: "example.net" },
  });
  const send = (path: string, init: RequestInit = {}) =>
    app.handle(new Request(origin + path, { ...init, headers: { host, ...init.headers } }));
  const exchange = (version?: string) =>
    send("/api/exchange", {
      method: "POST",
      headers: { "content-type": "application/json", ...versionHeader(version) },
      body: JSON.stringify({ secret }),
    });
  // The relay checks the agent's token on every call; this fake accepts any until `revoke`.
  const mcp = (bearer: string, version?: string) =>
    send(mcpPath, {
      method: "POST",
      headers: {
        authorization: "Bearer " + bearer,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...versionHeader(version),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
  return {
    send,
    exchange,
    mcp,
    calls,
    revoke() {
      revoked = true;
    },
  };
}

it.each(routes)(
  "refuses %s %s before authentication, body reads or upstream calls",
  async (method, path) => {
    const f = fixture();
    const result = await f.send(path!, {
      method,
      headers: { [header]: "99" },
      ...(method === "POST" ? { body: "not-json" } : {}),
    });
    expect(result.status).toBe(409);
    expect(await result.json()).toMatchObject({
      ok: false,
      api: "share-web",
      code: "api_version_too_new",
      apiVersions: { min: 1, max: 1 },
      discovery: "/api/mcp",
    });
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    expect(result.headers.get("x-content-type-options")).toBe("nosniff");
    expect(f.calls).toHaveLength(0);
  },
);

it.each(["2"])(
  "keeps authorization, revocation and body/rate bounds under every accepted version %s",
  async (version) => {
    release(2, 1);
    const f = fixture();
    const headers = versionHeader(version);
    expect((await f.send("/api/view/meta", { headers })).status).toBe(404);
    const exchanged = await f.exchange(version);
    const { session } = await exchanged.json();
    const cookie = exchanged.headers
      .getSetCookie()
      .map((value) => value.split(";", 1)[0])
      .join("; ");
    const authorized = { ...headers, cookie, "x-dohc-link-session": session };
    expect((await f.send("/api/view/meta", { headers: authorized })).status).toBe(200);
    expect(
      (
        await f.send("/api/view/collection-writes", {
          method: "POST",
          headers: { ...authorized, origin, "content-type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(404);
    expect(new URL(f.calls.at(-1)!.url).pathname).toBe("/sync/link/share");
    expect((await f.mcp(accessToken, version)).status).toBe(200);
    const calls = f.calls.length;
    const oversized = JSON.stringify({ secret, padding: "x".repeat(8192) });
    for (let i = 0; i < 12; i++)
      expect(
        (
          await f.send("/api/exchange", {
            method: "POST",
            headers: { ...headers, "content-type": "application/json" },
            body: oversized,
          })
        ).status,
      ).toBe(404);
    expect(
      (
        await f.send("/api/exchange", {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: oversized,
        })
      ).status,
    ).toBe(429);
    expect(f.calls).toHaveLength(calls);
    f.revoke();
    expect((await f.send("/api/view/meta", { headers: authorized })).status).toBe(404);
    const refusedAgent = await f.mcp(accessToken, version);
    expect(refusedAgent.status).toBe(401);
    expect(refusedAgent.headers.get("www-authenticate")).toContain('error="invalid_token"');
  },
);
