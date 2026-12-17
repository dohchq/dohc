import {
  accountDeletionKey,
  ACCOUNT_DELETION_PATH,
  ACCOUNT_DELETION_KEY_HEADER,
} from "@dohc/security-contract/account-deletion";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { serveFetchHandler } from "@dohc/service-http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SHARE_WEB_API_VERSION,
  SHARE_WEB_API_VERSION_HEADER,
} from "@dohc/workspace-contracts/relay-values";
import { linkRefusalBody } from "@dohc/security-contract/link-refusal";
import {
  createShareWebApplication,
  type CreateShareWebApplicationOptions,
  isCompressibleShareWebResponse,
  LINK_SESSION_RENEWAL_GRACE_MS,
  MAX_SESSIONS_PER_GRANT,
  SHARE_WEB_CSP,
  shareWebRefusalBody,
} from "./server";

const HOST = "share.example.test";
const CAP_ALPHA_1 = Buffer.alloc(32, 1).toString("base64url");
const CAP_ALPHA_2 = Buffer.alloc(32, 2).toString("base64url");
const SECRET_ALPHA = Buffer.alloc(32, 11).toString("base64url");
const SECRET_BETA = Buffer.alloc(32, 13).toString("base64url");
const PROFILE_ALPHA = Buffer.alloc(32, 14).toString("base64url");
const HANDOFF_CODE = Buffer.alloc(32, 31).toString("base64url");
const HANDOFF_EXCHANGE_KEY = "share-web-to-relay-handoff-exchange-key";
const PUBLIC_RELAY_URL = "https://relay.public.test";

function createShareWebHandler(
  options: Omit<CreateShareWebApplicationOptions, "publicRelayUrl"> & {
    publicRelayUrl?: string;
  },
): ReturnType<typeof createShareWebApplication>["handle"] {
  return createShareWebApplication({ publicRelayUrl: PUBLIC_RELAY_URL, ...options }).handle;
}

function request(path: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set("host", HOST);
  return new Request(`https://${HOST}${path}`, { ...init, headers });
}

function exchange(secret: string): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ secret }),
  };
}

function cookiePair(response: Response): string {
  const pair = cookiePairs(response).find(
    (cookie) => cookie.startsWith("dohc_share_") && !cookie.startsWith("dohc_share_profile_"),
  );
  if (!pair) throw new Error("viewer session cookie is missing");
  return pair;
}

function profileCookiePair(response: Response): string {
  const pair = cookiePairs(response).find((cookie) => cookie.startsWith("dohc_share_profile_"));
  if (!pair) throw new Error("protected profile cookie is missing");
  return pair;
}

function cookiePairs(response: Response): string[] {
  return response.headers.getSetCookie().map((cookie) => cookie.split(";", 1)[0]!);
}

function cookieHeader(...pairs: Array<string | undefined>): string {
  return pairs.filter((pair): pair is string => pair !== undefined).join("; ");
}

function capacityTestHandler(maxSessions: number): {
  handler: ReturnType<typeof createShareWebHandler>;
  exchangeFrom: (secret: string, clientId: number) => Promise<Response>;
} {
  let capabilityId = 0;
  let sessionId = 0;
  const token = (id: number): string => {
    const bytes = Buffer.alloc(32);
    bytes.writeUInt32BE(id, bytes.length - 4);
    return bytes.toString("base64url");
  };
  const relay = async (relayRequest: Request): Promise<Response> => {
    if (new URL(relayRequest.url).pathname === "/sync/link-exchange") {
      const { secret } = (await relayRequest.json()) as { secret: string };
      return Response.json({
        ok: true,
        grantId: secret === SECRET_BETA ? "grant-beta" : "grant-alpha",
        capabilityToken: token(++capabilityId),
        capabilityExpiresAtMs: 2_701_000,
      });
    }
    return Response.json({ ok: true });
  };
  const handler = createShareWebHandler({
    relayUrl: "http://relay.test",
    publicHosts: new Set([HOST]),
    fetchRelay: relay,
    nowMs: () => 1_000,
    newSessionToken: () => token(++sessionId),
    maxSessions,
  });
  return {
    handler,
    exchangeFrom: async (secret, clientId) => {
      const exchangeRequest = request("/api/exchange", exchange(secret));
      exchangeRequest.headers.set("x-dohc-share-web-client-ip", `client-${clientId}`);
      return await handler(exchangeRequest);
    },
  };
}

function expectSecurityHeaders(response: Response): void {
  expect(response.headers.get("content-security-policy")).toBe(SHARE_WEB_CSP);
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("work link page", () => {
  const reference = "aB_9-".repeat(8) + "aB_";
  const other = Buffer.alloc(32, 41).toString("base64url").slice(0, 43);

  it("answers every well-formed reference with the same page, which offers only Open in dohc", async () => {
    const fetchRelay = vi.fn();
    const handler = createShareWebHandler({
      relayUrl: "http://relay.test",
      publicHosts: new Set([HOST]),
      fetchRelay,
    });
    const first = await handler(request(`/l/${reference}`));
    const second = await handler(request(`/l/${other}`));

    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(first.headers.get("content-security-policy")).not.toContain("script");
    expect(first.headers.get("referrer-policy")).toBe("no-referrer");
    expect(first.headers.get("x-robots-tag")).toBe("noindex, nofollow, noarchive");
    expect(first.headers.get("cache-control")).toBe("private, no-store");
    const page = await first.text();
    expect(page).toContain(
      `<a href="dohc://l/${reference}?server=https%3A%2F%2F${HOST}">Open in dohc</a>`,
    );
    expect(page).not.toContain("<script");
    expect((await second.text()).replace(other, reference)).toBe(page);
    expect(fetchRelay).not.toHaveBeenCalled();
  });
});

describe("share-web sessions", () => {
  it("keeps valid and garbage viewer entries uniformly unindexable", async () => {
    const viewerAssetsDir = await mkdtemp(join(tmpdir(), "dohc-share-web-unfurl-"));
    try {
      await writeFile(
        join(viewerAssetsDir, "index.html"),
        '<!doctype html><title>dohc shared work</title><main id="root"></main>',
      );
      const handler = createShareWebHandler({
        relayUrl: "http://relay.test",
        publicHosts: new Set([HOST]),
        fetchRelay: vi.fn(),
        viewerAssetsDir,
      });
      const valid = await handler(
        request("/s/abcdefghijkl", {
          headers: { "user-agent": "ExampleBot/1.0", [SHARE_WEB_API_VERSION_HEADER]: "99" },
        }),
      );
      const garbage = await handler(
        request("/s/not-a-session", {
          headers: { "user-agent": "Mozilla/5.0", [SHARE_WEB_API_VERSION_HEADER]: "99" },
        }),
      );

      expect(valid.headers.get("x-robots-tag")).toBe("noindex, nofollow, noarchive");
      expect(garbage.headers.get("x-robots-tag")).toBe("noindex, nofollow, noarchive");
      expect(await valid.text()).toBe(await garbage.text());
    } finally {
      await rm(viewerAssetsDir, { recursive: true, force: true });
    }
  });

  it("lets browsers keep the viewer's hashed files and nothing else", async () => {
    const viewerAssetsDir = await mkdtemp(join(tmpdir(), "dohc-share-web-cache-"));
    try {
      await mkdir(join(viewerAssetsDir, "assets", "fonts", "Virgil"), { recursive: true });
      await writeFile(join(viewerAssetsDir, "index.html"), "page");
      await writeFile(join(viewerAssetsDir, "assets", "link-AbC12_-9.js"), "script");
      await writeFile(join(viewerAssetsDir, "assets", "viewer.js"), "unhashed");
      await writeFile(join(viewerAssetsDir, "assets", "favicon-AbC12_-9.svg"), "<svg/>");
      await writeFile(
        join(viewerAssetsDir, "assets", "fonts", "Virgil", "Virgil-Regular.woff2"),
        "font",
      );
      const handler = createShareWebHandler({
        relayUrl: "http://relay.test",
        publicHosts: new Set([HOST]),
        fetchRelay: vi.fn(),
        viewerAssetsDir,
      });
      const kept = await handler(request("/s/assets/link-AbC12_-9.js"));
      expect([kept.status, await kept.text()]).toEqual([200, "script"]);
      expect(kept.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      // A browser uses an icon only when it is served as SVG.
      const icon = await handler(request("/s/assets/favicon-AbC12_-9.svg"));
      expect(icon.headers.get("content-type")).toBe("image/svg+xml");

      const uncached = await Promise.all(
        [
          "/s",
          `/s/${SECRET_ALPHA}`,
          "/s/assets",
          "/s/assets/",
          "/s/assets/fonts",
          "/s/assets/fonts/Virgil/Virgil-Regular.woff2",
          "/s/assets/viewer.js",
          "/s/assets/missing-AbC12_-9.js",
          "/s/assets/%2e%2e/index.html",
          "/s/edit/assets/link-AbC12_-9.js",
          "/s/assets%2Flink-AbC12_-9.js",
          `/s/assets/${SECRET_ALPHA}`,
        ].map(async (path) => {
          const served = await handler(request(path));
          return [path, served.status, served.headers.get("cache-control")];
        }),
      );
      expect(uncached).toEqual([
        ["/s", 200, "private, no-store"],
        [`/s/${SECRET_ALPHA}`, 200, "private, no-store"],
        ["/s/assets", 200, "private, no-store"],
        ["/s/assets/", 404, "private, no-store"],
        ["/s/assets/fonts", 404, "private, no-store"],
        ["/s/assets/fonts/Virgil/Virgil-Regular.woff2", 200, "public, no-cache"],
        ["/s/assets/viewer.js", 200, "public, no-cache"],
        ["/s/assets/missing-AbC12_-9.js", 404, "private, no-store"],
        ["/s/assets/%2e%2e/index.html", 200, "private, no-store"],
        ["/s/edit/assets/link-AbC12_-9.js", 404, "private, no-store"],
        ["/s/assets%2Flink-AbC12_-9.js", 200, "private, no-store"],
        [`/s/assets/${SECRET_ALPHA}`, 404, "private, no-store"],
      ]);

      // Unhashed Excalidraw fonts revalidate via ETag/304 (never immutable).
      const font200 = await handler(request("/s/assets/fonts/Virgil/Virgil-Regular.woff2"));
      const fontEtag = font200.headers.get("etag")!;
      expect(fontEtag).toMatch(/^"[0-9a-f]{64}"$/u);
      expect(font200.headers.get("cache-control")).toBe("public, no-cache");
      for (const inm of [fontEtag, `W/${fontEtag}`]) {
        const font304 = await handler(
          request("/s/assets/fonts/Virgil/Virgil-Regular.woff2", {
            headers: { "if-none-match": inm },
          }),
        );
        expect(font304.status).toBe(304);
        expect(font304.headers.get("etag")).toBe(fontEtag);
        expect(font304.headers.get("cache-control")).toBe("public, no-cache");
        expectSecurityHeaders(font304);
        expect(await font304.text()).toBe("");
      }

      // Unhashed compressible assets under /s/assets/ keep Vary: Accept-Encoding on 304.
      const viewerJs200 = await handler(request("/s/assets/viewer.js"));
      const viewerJs304 = await handler(
        request("/s/assets/viewer.js", {
          headers: { "if-none-match": viewerJs200.headers.get("etag")! },
        }),
      );
      expect(viewerJs304.status).toBe(304);
      expect(viewerJs304.headers.get("vary")).toBe("Accept-Encoding");
      expect(viewerJs304.headers.get("cache-control")).toBe("public, no-cache");
      expectSecurityHeaders(viewerJs304);
    } finally {
      await rm(viewerAssetsDir, { recursive: true, force: true });
    }
  });

  it("identifies exchange requests to the relay with the configured key", async () => {
    const relayExchangeKey = "share-web-to-relay-test-exchange-key";
    const clientAddress = "198.51.100.23";
    let receivedRelayExchangeKey: string | null = null;
    let receivedClientAddress: string | null = null;
    const relay = async (relayRequest: Request): Promise<Response> => {
      expect(new URL(relayRequest.url).pathname).toBe("/sync/link-exchange");
      receivedRelayExchangeKey = relayRequest.headers.get("x-dohc-relay-exchange-key");
      receivedClientAddress = relayRequest.headers.get("x-dohc-relay-client-ip");
      return Response.json({
        ok: true,
        grantId: "grant-alpha",
        capabilityToken: CAP_ALPHA_1,
        capabilityExpiresAtMs: 2_701_000,
      });
    };
    const handler = createShareWebHandler({
      relayUrl: "http://relay.test",
      relayExchangeKey,
      publicHosts: new Set([HOST]),
      fetchRelay: relay,
      nowMs: () => 1_000,
      newSessionToken: () => Buffer.alloc(32, 21).toString("base64url"),
    });

    const exchangeRequest = request("/api/exchange", exchange(SECRET_ALPHA));
    exchangeRequest.headers.set("x-dohc-share-web-client-ip", clientAddress);
    const exchanged = await handler(exchangeRequest);

    expect(exchanged.status).toBe(200);
    expect(receivedRelayExchangeKey).toBe(relayExchangeKey);
    expect(receivedClientAddress).toBe(clientAddress);
  });

  describe.each(["api_version_too_old", "api_version_too_new"] as const)(
    "a relay that refuses share-web's API version (%s)",
    (code) => {
      const versionRefused = () =>
        Response.json({ ok: false, code, error: "relay text" }, { status: 400 });
      const expected = { ok: false, error: "not found" };

      it("answers an exchange with an opaque refusal", async () => {
        const handler = createShareWebHandler({
          relayUrl: "http://relay.test",
          publicHosts: new Set([HOST]),
          fetchRelay: async () => versionRefused(),
        });
        const response = await handler(request("/api/exchange", exchange(SECRET_ALPHA)));
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual(expected);
      });
    },
  );

  it("cancels a stalled relay exchange at the configured timeout", async () => {
    const path = "/api/exchange";
    vi.useFakeTimers();
    const browserAbort = new AbortController();
    try {
      let markStarted!: (request: Request) => void;
      const started = new Promise<Request>((resolve) => {
        markStarted = resolve;
      });
      let calls = 0;
      const handler = createShareWebHandler({
        relayUrl: "http://relay.test",
        publicHosts: new Set([HOST]),
        relayTimeoutMs: 250,
        nowMs: () => 1_000,
        fetchRelay: async (relayRequest) => {
          expect(new URL(relayRequest.url).pathname).toBe("/sync/link-exchange");
          if (++calls === 1) {
            markStarted(relayRequest);
            return new Promise<Response>((_resolve, reject) => {
              relayRequest.signal.addEventListener(
                "abort",
                () => reject(relayRequest.signal.reason),
                { once: true },
              );
            });
          }
          return Response.json({
            ok: true,
            grantId: "grant-alpha",
            capabilityToken: CAP_ALPHA_1,
            capabilityExpiresAtMs: 2_701_000,
          });
        },
      });
      const pending = handler(
        request(path, { ...exchange(SECRET_ALPHA), signal: browserAbort.signal }),
      );
      const relayRequest = await started;
      await vi.advanceTimersByTimeAsync(249);
      expect(relayRequest.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(relayRequest.signal.aborted).toBe(true);
      const refused = await pending;
      expect(refused.status).toBe(404);
      expect(refused.headers.has("set-cookie")).toBe(false);
      expect((await handler(request(path, exchange(SECRET_ALPHA)))).status).toBe(200);
      expect(calls).toBe(2);
    } finally {
      browserAbort.abort();
      vi.useRealTimers();
    }
  });

  it("evicts a full grant's oldest session before another grant's session", async () => {
    const { handler, exchangeFrom } = capacityTestHandler(MAX_SESSIONS_PER_GRANT + 1);

    const betaExchange = await exchangeFrom(SECRET_BETA, 0);
    const beta = (await betaExchange.json()) as { session: string };
    const betaCookie = cookiePair(betaExchange);
    let oldestAlpha: { cookie: string; session: string } | null = null;
    for (let index = 0; index < MAX_SESSIONS_PER_GRANT; index += 1) {
      const alphaExchange = await exchangeFrom(SECRET_ALPHA, index + 1);
      if (index === 0) {
        oldestAlpha = {
          cookie: cookiePair(alphaExchange),
          session: ((await alphaExchange.json()) as { session: string }).session,
        };
      }
    }
    expect(oldestAlpha).not.toBeNull();

    await exchangeFrom(SECRET_ALPHA, MAX_SESSIONS_PER_GRANT + 1);

    const betaView = await handler(
      request("/api/view/meta", {
        headers: { cookie: betaCookie, "x-dohc-link-session": beta.session },
      }),
    );
    expect(betaView.status).toBe(200);
    const oldestAlphaView = await handler(
      request("/api/view/meta", {
        headers: {
          cookie: oldestAlpha!.cookie,
          "x-dohc-link-session": oldestAlpha!.session,
        },
      }),
    );
    expect(oldestAlphaView.status).toBe(404);
  });

  it("mints the required host-only cookie and keeps relay capability data server-side", async () => {
    const relayRequests: Request[] = [];
    const relay = async (relayRequest: Request): Promise<Response> => {
      relayRequests.push(relayRequest.clone());
      if (new URL(relayRequest.url).pathname === "/sync/link-exchange") {
        return Response.json({
          ok: true,
          grantId: "grant-alpha",
          capabilityToken: CAP_ALPHA_1,
          capabilityExpiresAtMs: 2_701_000,
        });
      }
      expect(relayRequest.headers.get("authorization")).toBe(`LinkCapability ${CAP_ALPHA_1}`);
      return Response.json({
        ok: true,
        access: "view",
        lastSettledAtMs: 800_000,
        granterEmail: "owner@example.test",
      });
    };
    const info = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const handler = createShareWebHandler({
      relayUrl: "http://relay.test",
      publicHosts: new Set([HOST]),
      fetchRelay: relay,
      nowMs: () => 1_000,
      newSessionToken: () => Buffer.alloc(32, 20).toString("base64url"),
    });

    const exchanged = await handler(request("/api/exchange", exchange(SECRET_ALPHA)));
    expect(exchanged.status).toBe(200);
    expectSecurityHeaders(exchanged);
    const setCookie = exchanged.headers.get("set-cookie")!;
    expect(setCookie).toContain("; Path=/;");
    expect(setCookie).toContain("; Secure;");
    expect(setCookie).toContain("; HttpOnly;");
    expect(setCookie).toContain("; SameSite=Strict");
    expect(setCookie).not.toMatch(/(?:^|;)\s*Domain=/iu);
    const cookieToken = cookiePair(exchanged).split("=", 2)[1]!;
    expect(Buffer.from(cookieToken, "base64url")).toHaveLength(32);
    const body = (await exchanged.json()) as { session: string };
    expect(JSON.stringify(body)).not.toContain(CAP_ALPHA_1);

    const meta = await handler(
      request("/api/view/meta", {
        headers: {
          cookie: cookiePair(exchanged),
          "x-dohc-link-session": body.session,
        },
      }),
    );
    expect(meta.status).toBe(200);
    expect(meta.headers.get("cache-control")).toBe("private, no-store");
    expectSecurityHeaders(meta);
    expect(await meta.json()).toMatchObject({ granterEmail: "owner@example.test" });
    expect(relayRequests).toHaveLength(2);

    const logged = [...info.mock.calls, ...errors.mock.calls].flat().map(String).join("\n");
    expect(logged).not.toContain(SECRET_ALPHA);
    expect(logged).not.toContain(CAP_ALPHA_1);
  });

  it("renews an active session before expiry and keeps it usable past the old expiry", async () => {
    const relayExchangeKey = "share-web-to-relay-refresh-exchange-key";
    let now = 1_000;
    let refreshCalls = 0;
    const readCapabilities: string[] = [];
    const handler = createShareWebHandler({
      relayUrl: "http://relay.test",
      relayExchangeKey,
      publicHosts: new Set([HOST]),
      nowMs: () => now,
      newSessionToken: () => Buffer.alloc(32, 26).toString("base64url"),
      fetchRelay: async (relayRequest) => {
        const pathname = new URL(relayRequest.url).pathname;
        if (pathname === "/sync/link-exchange") {
          return Response.json({
            ok: true,
            grantId: "grant-renewed",
            capabilityToken: CAP_ALPHA_1,
            capabilityExpiresAtMs: 2_701_000,
          });
        }
        if (pathname === "/sync/link-refresh") {
          refreshCalls += 1;
          expect(relayRequest.method).toBe("POST");
          expect(relayRequest.headers.get("authorization")).toBe(`LinkCapability ${CAP_ALPHA_1}`);
          expect(relayRequest.headers.get("x-dohc-relay-exchange-key")).toBe(relayExchangeKey);
          expect(await relayRequest.text()).toBe("");
          return Response.json({
            ok: true,
            grantId: "grant-renewed",
            capabilityToken: CAP_ALPHA_2,
            capabilityExpiresAtMs: now + 2_700_000,
          });
        }
        const authorization = relayRequest.headers.get("authorization") ?? "";
        readCapabilities.push(authorization);
        if (
          authorization === `LinkCapability ${CAP_ALPHA_1}` ||
          authorization === `LinkCapability ${CAP_ALPHA_2}`
        ) {
          return Response.json({ ok: true, access: "view" });
        }
        return new Response("relay capability refusal", { status: 401 });
      },
    });

    const exchanged = await handler(request("/api/exchange", exchange(SECRET_ALPHA)));
    const body = (await exchanged.json()) as { session: string };
    const sessionHeaders = {
      cookie: cookiePair(exchanged),
      "x-dohc-link-session": body.session,
    };

    now = 2_000_001;
    const renewed = await handler(request("/api/view/meta", { headers: sessionHeaders }));
    expect(renewed.status).toBe(200);

    now = 2_701_001;
    const afterOldExpiry = await handler(request("/api/view/meta", { headers: sessionHeaders }));
    expect(afterOldExpiry.status).toBe(200);
    expect(refreshCalls).toBe(1);
    expect(readCapabilities).toEqual([
      `LinkCapability ${CAP_ALPHA_2}`,
      `LinkCapability ${CAP_ALPHA_2}`,
    ]);
    expect(cookiePair(renewed)).toBe(sessionHeaders.cookie);
    expect(renewed.headers.get("set-cookie")).toContain("Max-Age=607500");
  });

  it("renews a session with less left than an app opened from it may run, launch included", async () => {
    let refreshCalls = 0;
    const handler = createShareWebHandler({
      relayUrl: "http://relay.test",
      relayExchangeKey: "share-web-to-relay-refresh-exchange-key",
      publicHosts: new Set([HOST]),
      nowMs: () => 1_000,
      newSessionToken: () => Buffer.alloc(32, 28).toString("base64url"),
      fetchRelay: async (relayRequest) => {
        const pathname = new URL(relayRequest.url).pathname;
        if (pathname === "/sync/link-exchange" || pathname === "/sync/link-refresh") {
          if (pathname === "/sync/link-refresh") refreshCalls += 1;
          return Response.json({
            ok: true,
            grantId: "grant-short",
            capabilityToken: refreshCalls ? CAP_ALPHA_2 : CAP_ALPHA_1,
            capabilityExpiresAtMs: 1_000 + (refreshCalls ? 45 : 31) * 60_000,
          });
        }
        return Response.json({ ok: true, access: "view" });
      },
    });

    const exchanged = await handler(request("/api/exchange", exchange(SECRET_ALPHA)));
    const body = (await exchanged.json()) as { session: string };
    const read = await handler(
      request("/api/view/meta", {
        headers: { cookie: cookiePair(exchanged), "x-dohc-link-session": body.session },
      }),
    );
    expect(read.status).toBe(200);
    expect(refreshCalls).toBe(1);
  });

  it("deletes a near-expiry session when relay refresh answers 404", async () => {
    let now = 1_000;
    let refreshCalls = 0;
    let readCalls = 0;
    const handler = createShareWebHandler({
      relayUrl: "http://relay.test",
      relayExchangeKey: "share-web-to-relay-refresh-exchange-key",
      publicHosts: new Set([HOST]),
      nowMs: () => now,
      newSessionToken: () => Buffer.alloc(32, 27).toString("base64url"),
      fetchRelay: async (relayRequest) => {
        const pathname = new URL(relayRequest.url).pathname;
        if (pathname === "/sync/link-exchange") {
          return Response.json({
            ok: true,
            grantId: "grant-refused-refresh",
            capabilityToken: CAP_ALPHA_1,
            capabilityExpiresAtMs: 2_701_000,
          });
        }
        if (pathname === "/sync/link-refresh") {
          refreshCalls += 1;
          return new Response("relay refresh refusal", { status: 404 });
        }
        readCalls += 1;
        return Response.json({ ok: true, access: "view" });
      },
    });

    const exchanged = await handler(request("/api/exchange", exchange(SECRET_ALPHA)));
    const body = (await exchanged.json()) as { session: string };
    const sessionHeaders = {
      cookie: cookiePair(exchanged),
      "x-dohc-link-session": body.session,
    };
    now = 901_001;

    const refusedRefresh = await handler(request("/api/view/meta", { headers: sessionHeaders }));
    const afterDeletion = await handler(request("/api/view/meta", { headers: sessionHeaders }));

    for (const refusal of [refusedRefresh, afterDeletion]) {
      expect(refusal.status).toBe(404);
      expect(await refusal.text()).toBe(shareWebRefusalBody);
    }
    expect(refreshCalls).toBe(1);
    expect(readCalls).toBe(0);
  });

  it("rejects hostile hosts and returns one refusal body for every public failure", async () => {
    let relayCalls = 0;
    const handler = createShareWebHandler({
      relayUrl: "http://relay.test",
      publicHosts: new Set([HOST]),
      fetchRelay: async () => {
        relayCalls += 1;
        return new Response("relay detail", { status: 500 });
      },
    });

    const hostile = await handler(
      new Request("https://evil.example/api/exchange", {
        method: "POST",
        headers: { host: "evil.example" },
        body: JSON.stringify({ secret: SECRET_ALPHA }),
      }),
    );
    const malformed = await handler(request("/api/exchange", exchange("not-a-secret")));
    const relayFailure = await handler(request("/api/exchange", exchange(SECRET_ALPHA)));
    const missingSession = await handler(request("/api/view/meta"));
    const unknownPath = await handler(request("/not-found"));

    for (const refusal of [hostile, malformed, relayFailure, missingSession, unknownPath]) {
      expect(refusal.status).toBe(404);
      expect(await refusal.text()).toBe(shareWebRefusalBody);
      expectSecurityHeaders(refusal);
    }
    expect(relayCalls).toBe(1);
  });

  it("exchanges a link secret only from a JSON request that no other site sent", async () => {
    let exchanges = 0;
    const handler = createShareWebHandler({
      relayUrl: "http://relay.test",
      publicHosts: new Set([HOST]),
      nowMs: () => 1_000,
      fetchRelay: async () => {
        exchanges += 1;
        return Response.json({
          ok: true,
          grantId: "grant-exchange-transport",
          capabilityToken: CAP_ALPHA_1,
          capabilityExpiresAtMs: 2_701_000,
        });
      },
    });
    const send = (headers: Record<string, string>) =>
      handler(
        request("/api/exchange", {
          method: "POST",
          headers,
          body: JSON.stringify({ secret: SECRET_ALPHA }),
        }),
      );

    for (const headers of [
      {},
      { "content-type": "text/plain" },
      { "content-type": "application/x-www-form-urlencoded" },
      { "content-type": "application/json", "sec-fetch-site": "cross-site" },
      { "content-type": "application/json", "sec-fetch-site": "same-site" },
    ] as Array<Record<string, string>>) {
      const refusal = await send(headers);
      expect(
        {
          status: refusal.status,
          body: await refusal.text(),
          cookies: refusal.headers.getSetCookie(),
        },
        JSON.stringify(headers),
      ).toEqual({ status: 404, body: shareWebRefusalBody, cookies: [] });
    }
    expect(exchanges).toBe(0);

    for (const headers of [
      { "content-type": "application/json" },
      { "content-type": "application/json; charset=utf-8", "sec-fetch-site": "same-origin" },
    ] as Array<Record<string, string>>) {
      expect((await send(headers)).status, JSON.stringify(headers)).toBe(200);
    }
    expect(exchanges).toBe(2);
  });

  it("preserves relay exchange admission without exposing relay details", async () => {
    const handler = createShareWebHandler({
      relayUrl: "http://relay.test",
      publicHosts: new Set([HOST]),
      fetchRelay: async () => new Response("private relay details", { status: 429 }),
    });
    const response = await handler(request("/api/exchange", exchange(SECRET_ALPHA)));
    expect(response.status).toBe(429);
    expect(await response.text()).toBe(shareWebRefusalBody);
    expectSecurityHeaders(response);
  });

  it("limits in-flight blob streams independently for each viewer session", async () => {
    const blobSha = "c".repeat(64);
    let tokenId = 0;
    let blobReads = 0;
    const handler = createShareWebHandler({
      relayUrl: "http://relay.test",
      publicHosts: new Set([HOST]),
      nowMs: () => 1_000,
      newSessionToken: () => Buffer.alloc(32, ++tokenId).toString("base64url"),
      fetchRelay: async (relayRequest) => {
        if (new URL(relayRequest.url).pathname === "/sync/link-exchange") {
          return Response.json({
            ok: true,
            grantId: "grant-shared-blob-budget",
            capabilityToken: CAP_ALPHA_1,
            capabilityExpiresAtMs: 2_701_000,
          });
        }
        blobReads += 1;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(12));
            },
          }),
        );
      },
    });
    const exchangedA = await handler(request("/api/exchange", exchange(SECRET_ALPHA)));
    const exchangedB = await handler(request("/api/exchange", exchange(SECRET_ALPHA)));
    const sessionA = (await exchangedA.json()) as { session: string };
    const sessionB = (await exchangedB.json()) as { session: string };
    const headersA = {
      cookie: cookiePair(exchangedA),
      "x-dohc-link-session": sessionA.session,
    };
    const headersB = {
      cookie: cookiePair(exchangedB),
      "x-dohc-link-session": sessionB.session,
    };

    const heldByA = await Promise.all(
      Array.from({ length: 8 }, () =>
        handler(request(`/api/view/blob/${blobSha}`, { headers: headersA })),
      ),
    );
    const requestedByB = await handler(request(`/api/view/blob/${blobSha}`, { headers: headersB }));
    const ninthFromA = await handler(request(`/api/view/blob/${blobSha}`, { headers: headersA }));

    try {
      expect(heldByA.map(({ status }) => status)).toEqual(Array(8).fill(200));
      expect(requestedByB.status).toBe(200);
      expect(ninthFromA.status).toBe(503);
      expect(blobReads).toBe(9);
    } finally {
      await Promise.all(
        [...heldByA, requestedByB, ninthFromA].map((response) => response.body?.cancel()),
      );
    }
  });

  it("serves only raster signatures inline and forces SVG and other bytes to download", async () => {
    const pngSha = "a".repeat(64);
    const svgSha = "b".repeat(64);
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
    const svg = Buffer.from('<svg onload="alert(1)"></svg>');
    const handler = createShareWebHandler({
      relayUrl: "http://relay.test",
      publicHosts: new Set([HOST]),
      nowMs: () => 1_000,
      newSessionToken: () => Buffer.alloc(32, 21).toString("base64url"),
      fetchRelay: async (relayRequest) => {
        const pathname = new URL(relayRequest.url).pathname;
        if (pathname === "/sync/link-exchange") {
          return Response.json({
            ok: true,
            grantId: "grant-images",
            capabilityToken: CAP_ALPHA_1,
            capabilityExpiresAtMs: 2_701_000,
          });
        }
        if (pathname.endsWith(pngSha))
          return new Response(png, { headers: { "x-dohc-content-kind": "binary" } });
        if (pathname.endsWith(svgSha))
          return new Response(svg, { headers: { "x-dohc-content-kind": "text" } });
        return new Response("missing", { status: 404 });
      },
    });
    const exchanged = await handler(request("/api/exchange", exchange(SECRET_ALPHA)));
    const body = (await exchanged.json()) as { session: string };
    const headers = { cookie: cookiePair(exchanged) };

    const pngResponse = await handler(
      request(`/api/view/blob/${pngSha}?session=${body.session}`, { headers }),
    );
    expect(pngResponse.headers.get("content-type")).toBe("image/png");
    expect(pngResponse.headers.get("content-disposition")).toBeNull();
    expect(pngResponse.headers.get("x-dohc-content-kind")).toBeNull();
    expectSecurityHeaders(pngResponse);

    const svgResponse = await handler(
      request(`/api/view/blob/${svgSha}?session=${body.session}`, { headers }),
    );
    expect(svgResponse.headers.get("content-type")).toBe("application/octet-stream");
    expect(svgResponse.headers.get("content-disposition")).toBe("attachment");
    expect(svgResponse.headers.get("x-dohc-content-kind")).toBeNull();
    expect(svgResponse.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await svgResponse.text()).toContain("<svg");
  });
});

describe("share-web relay call", () => {
  const blobSha = "f".repeat(64);
  const routes: Array<{ name: string; path: string; method?: string; body?: string }> = [
    { name: "handoff", path: "/api/handoff", method: "POST" },
    { name: "discussion", path: "/api/view/discussion" },
    {
      name: "discussion append",
      path: "/api/view/discussion",
      method: "POST",
      body: JSON.stringify({ body: "hello", idempotencyKey: "relay-call" }),
    },
    { name: "discussion activity", path: "/api/view/discussion/activity?since=0&hold=0&limit=100" },
    { name: "meta", path: "/api/view/meta" },
    { name: "chat channels", path: "/api/view/chat/channels" },
    { name: "current", path: "/api/view/current" },
    { name: "log", path: "/api/view/log?since=0&hold=0&current=true" },
    { name: "blob", path: `/api/view/blob/${blobSha}` },
  ];
  // A lost or unreadable answer to all but a handoff says nothing about the link, so it is retryable.
  // Only these read a refusal's whole body, so only they see it break.

  // The fake relay answers exchange and refresh itself; `relay` answers the route's call.
  async function linkSession(
    relay: (relayRequest: Request) => Promise<Response>,
    capabilityExpiresAtMs = 2_701_000,
  ) {
    const calls: Request[] = [];
    let tokenByte = 100;
    const handler = createShareWebHandler({
      relayUrl: "http://relay.test",
      relayExchangeKey: "relay-call-key",
      publicHosts: new Set([HOST]),
      maxSessions: 1,
      nowMs: () => 1_000,
      newSessionToken: () => Buffer.alloc(32, ++tokenByte).toString("base64url"),
      newProfileSecret: () => PROFILE_ALPHA,
      fetchRelay: async (relayRequest) => {
        const pathname = new URL(relayRequest.url).pathname;
        if (pathname === "/sync/link-exchange" || pathname === "/sync/link-refresh") {
          const refresh = pathname === "/sync/link-refresh";
          return Response.json({
            ok: true,
            grantId: "grant-relay-call",
            capabilityToken: refresh ? CAP_ALPHA_2 : CAP_ALPHA_1,
            capabilityExpiresAtMs: refresh ? 2_701_000 : capabilityExpiresAtMs,
          });
        }
        calls.push(relayRequest);
        return await relay(relayRequest);
      },
    });
    const exchanged = await handler(request("/api/exchange", exchange(SECRET_ALPHA)));
    const { session } = (await exchanged.clone().json()) as { session: string };
    const sessionCookie = cookiePair(exchanged);
    const cookie = cookieHeader(sessionCookie, profileCookiePair(exchanged));
    return {
      calls,
      sessionCookie,
      call: (target: (typeof routes)[number], signal?: AbortSignal) =>
        handler(
          request(target.path, {
            method: target.method ?? "GET",
            headers: {
              cookie,
              origin: `https://${HOST}`,
              "x-dohc-link-session": session,
              ...(target.body === undefined ? {} : { "content-type": "application/json" }),
            },
            body: target.body,
            signal,
          }),
        ),
      // With one session allowed, a second exchange replaces this one.
      replace: () => handler(request("/api/exchange", exchange(SECRET_ALPHA))),
    };
  }

  const supersededStatus: Record<string, number> = {
    log: 404,
    "discussion activity": 404,
    discussion: 404,
    "discussion append": 404,
    "chat channels": 404,
  };

  it.each(
    routes.flatMap((target) => [
      { ...target, settle: "answers" },
      { ...target, settle: "fails" },
    ]),
  )("renews no cookie when $name $settle after its session was replaced", async (target) => {
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let settle!: () => void;
    const state = await linkSession(async () => {
      markStarted();
      await new Promise<void>((resolve) => {
        settle = resolve;
      });
      if (target.settle === "fails") throw new Error("relay connection reset");
      return Response.json({ ok: true, code: HANDOFF_CODE, expiresAtMs: 301_000 });
    }, 200_000);

    const pending = state.call(target);
    await started;
    expect((await state.replace()).status).toBe(200);
    settle();

    const answer = await pending;
    expect(answer.status).toBe(
      // A failure after the session ended has no session left to try again with.
      supersededStatus[target.name] ?? (target.settle === "answers" ? 200 : 404),
    );
    expect(answer.headers.has("set-cookie")).toBe(false);
    await answer.body?.cancel();
  });
});

describe("share-web protected discussion proxy", () => {
  const MAX_RELAY_RESPONSE_BYTES = 2 * 1024 * 1024;
  const activityPath = "/api/view/discussion/activity?since=0&hold=0&limit=100";
  const publicActivity = {
    ok: true,
    access: "comment",
    latestRevision: 0,
    cursorRevision: 0,
    hasMore: false,
    messages: [],
    composerState: "available",
    profileName: null,
  };
  const logPath = "/api/view/log?since=0&hold=30000&limit=100&current=true";
  const publicLog = { ops: [], nextCursor: 0, hasMore: false };
  const followPath = "/api/view/chat/messages?channelWireId=wire&since=0&hold=30000";
  const publicFollow = { ok: true, messages: [], nextCursor: 0, hasMore: false };
  const holdRoutes = [
    { kind: "activity", path: activityPath, publicBody: publicActivity },
    { kind: "log", path: logPath, publicBody: publicLog },
    { kind: "channel follow", path: followPath, publicBody: publicFollow },
  ];

  function sessionHeaders(discriminator: string, cookies: string): HeadersInit {
    return {
      cookie: cookies,
      origin: `https://${HOST}`,
      "x-dohc-link-session": discriminator,
    };
  }

  function publicMessage(body: string): Record<string, unknown> {
    return {
      ok: true,
      message: {
        messageId: "public-message",
        createdAtMs: 2_000,
        deleted: false,
        body,
        author: {
          kind: "link",
          displayName: "Public profile",
          unverified: true,
        },
      },
    };
  }

  async function discussionSession(
    handler: ReturnType<typeof createShareWebHandler>,
    secret = SECRET_ALPHA,
  ): Promise<{ session: string; cookies: string }> {
    const exchanged = await handler(request("/api/exchange", exchange(secret)));
    const { session } = (await exchanged.clone().json()) as { session: string };
    return {
      session,
      cookies: cookieHeader(cookiePair(exchanged), profileCookiePair(exchanged)),
    };
  }

  async function expectDiscussionUnavailable(response: Response): Promise<void> {
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual(linkRefusalBody("link_unavailable"));
  }

  it("cancels on the first relay byte beyond 2 MiB without pulling later chunks", async () => {
    let pulls = 0;
    let cancellations = 0;
    const chunks = [new Uint8Array(MAX_RELAY_RESPONSE_BYTES), Uint8Array.of(1), Uint8Array.of(2)];
    const handler = createShareWebHandler({
      relayUrl: "http://relay.test",
      relayExchangeKey: "discussion-relay-key",
      publicHosts: new Set([HOST]),
      nowMs: () => 1_000,
      newSessionToken: () => Buffer.alloc(32, 72).toString("base64url"),
      newProfileSecret: () => PROFILE_ALPHA,
      fetchRelay: async (relayRequest) => {
        if (new URL(relayRequest.url).pathname === "/sync/link-exchange") {
          return Response.json({
            ok: true,
            grantId: "grant-response-overflow",
            capabilityToken: CAP_ALPHA_1,
            capabilityExpiresAtMs: 2_701_000,
          });
        }
        return new Response(
          new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                const chunk = chunks[pulls++];
                if (chunk) controller.enqueue(chunk);
                else controller.close();
              },
              cancel() {
                cancellations += 1;
              },
            },
            { highWaterMark: 0 },
          ),
        );
      },
    });
    const state = await discussionSession(handler);

    const received = await handler(
      request("/api/view/discussion", {
        headers: sessionHeaders(state.session, state.cookies),
      }),
    );

    await expectDiscussionUnavailable(received);
    expect(pulls).toBe(2);
    expect(cancellations).toBe(1);
  });

  it.each(holdRoutes)(
    "admits eight $kind holds per session and answers the ninth as busy",
    async ({ path, publicBody }) => {
      let activityCalls = 0;
      let markEightStarted: (() => void) | undefined;
      const eightStarted = new Promise<void>((resolve) => {
        markEightStarted = resolve;
      });
      const heldResolvers: Array<(response: Response) => void> = [];
      const handler = createShareWebHandler({
        relayUrl: "http://relay.test",
        relayExchangeKey: "discussion-relay-key",
        publicHosts: new Set([HOST]),
        nowMs: () => 1_000,
        newSessionToken: () => Buffer.alloc(32, 74).toString("base64url"),
        newProfileSecret: () => PROFILE_ALPHA,
        fetchRelay: async (relayRequest) => {
          if (new URL(relayRequest.url).pathname === "/sync/link-exchange") {
            return Response.json({
              ok: true,
              grantId: "grant-activity-session-bound",
              capabilityToken: CAP_ALPHA_1,
              capabilityExpiresAtMs: 2_701_000,
            });
          }
          activityCalls += 1;
          if (activityCalls <= 8) {
            if (activityCalls === 8) markEightStarted?.();
            return await new Promise<Response>((resolve) => heldResolvers.push(resolve));
          }
          return Response.json(publicBody);
        },
      });
      const state = await discussionSession(handler);
      const headers = sessionHeaders(state.session, state.cookies);
      const held = Array.from({ length: 8 }, () => handler(request(path, { headers })));
      await eightStarted;

      const ninth = await handler(request(path, { headers }));

      try {
        await expectDiscussionUnavailable(ninth);
        expect(activityCalls).toBe(8);
      } finally {
        for (const resolve of heldResolvers) resolve(Response.json(publicBody));
        await Promise.all(held);
      }

      const afterRelease = await handler(request(path, { headers }));
      expect(afterRelease.status).toBe(200);
    },
  );

  it("persists and renews a profile without making it viewer authority", async () => {
    let sessionNumber = 0;
    let discussionCalls = 0;
    const handler = createShareWebHandler({
      relayUrl: "http://relay.test",
      relayExchangeKey: "discussion-relay-key",
      publicHosts: new Set([HOST]),
      maxSessions: 1,
      nowMs: () => 1_000,
      newSessionToken: () => Buffer.alloc(32, 30 + ++sessionNumber).toString("base64url"),
      newProfileSecret: () => PROFILE_ALPHA,
      fetchRelay: async (relayRequest) => {
        if (new URL(relayRequest.url).pathname === "/sync/link-exchange") {
          return Response.json({
            ok: true,
            grantId: "grant-alpha",
            capabilityToken: CAP_ALPHA_1,
            capabilityExpiresAtMs: 2_701_000,
          });
        }
        discussionCalls += 1;
        return Response.json(publicMessage("unexpected"));
      },
    });

    const first = await handler(request("/api/exchange", exchange(SECRET_ALPHA)));
    const firstBody = (await first.clone().json()) as { session: string };
    const firstSession = cookiePair(first);
    const firstProfile = profileCookiePair(first);
    const expectedProfileCookie =
      `${firstProfile}; Path=/; Max-Age=34560000; ` + "Secure; HttpOnly; SameSite=Strict";
    expect(
      first.headers
        .getSetCookie()
        .find((cookie) => cookie.startsWith(`dohc_share_profile_${firstBody.session}=`)),
    ).toBe(expectedProfileCookie);

    const renewed = await handler(
      request("/api/exchange", {
        ...exchange(SECRET_ALPHA),
        headers: {
          ...exchange(SECRET_ALPHA).headers,
          cookie: cookieHeader(firstSession, firstProfile),
        },
      }),
    );
    expect(profileCookiePair(renewed)).toBe(firstProfile);
    expect(
      renewed.headers
        .getSetCookie()
        .find((cookie) => cookie.startsWith(`dohc_share_profile_${firstBody.session}=`)),
    ).toBe(expectedProfileCookie);

    const staleHeaders = sessionHeaders(
      firstBody.session,
      cookieHeader(firstSession, firstProfile),
    );
    const read = await handler(
      request(`/api/view/discussion?session=${firstBody.session}`, {
        headers: staleHeaders,
      }),
    );
    const write = await handler(
      request("/api/view/discussion", {
        method: "POST",
        headers: {
          ...staleHeaders,
          "content-type": "application/json",
        },
        body: JSON.stringify({ body: "stale", idempotencyKey: "stale-profile" }),
      }),
    );
    for (const refusal of [read, write]) {
      expect({ status: refusal.status, body: await refusal.text() }).toEqual({
        status: 404,
        body: shareWebRefusalBody,
      });
    }
    expect(discussionCalls).toBe(0);
  });

  it("keeps the profile server-only and sends it only on protected discussion requests", async () => {
    const relayKey = "discussion-relay-key-sentinel";
    const relayRequests: Request[] = [];
    const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const handler = createShareWebHandler({
      relayUrl: "http://relay.test",
      relayExchangeKey: relayKey,
      publicHosts: new Set([HOST]),
      nowMs: () => 1_000,
      newSessionToken: () => Buffer.alloc(32, 50).toString("base64url"),
      newProfileSecret: () => PROFILE_ALPHA,
      fetchRelay: async (relayRequest) => {
        relayRequests.push(relayRequest.clone());
        const url = new URL(relayRequest.url);
        if (url.pathname === "/sync/link-exchange") {
          return Response.json({
            ok: true,
            grantId: "grant-profile-sentinel",
            capabilityToken: CAP_ALPHA_1,
            capabilityExpiresAtMs: 2_701_000,
          });
        }
        if (relayRequest.method === "GET") {
          return Response.json({ ok: true, messages: [], nextCursor: null });
        }
        return Response.json(publicMessage("accepted public body"));
      },
    });
    const exchanged = await handler(request("/api/exchange", exchange(SECRET_ALPHA)));
    const exchangeBody = (await exchanged.clone().json()) as { session: string };
    const cookies = cookieHeader(cookiePair(exchanged), profileCookiePair(exchanged));

    const read = await handler(
      request(
        `/api/view/discussion?session=${exchangeBody.session}&direction=newest-first&limit=17&cursor=abc`,
        { headers: { cookie: cookies } },
      ),
    );
    const appendText = JSON.stringify({
      body: "accepted public body",
      claimedName: "Public profile",
      idempotencyKey: "append-once",
    });
    const append = await handler(
      request("/api/view/discussion", {
        method: "POST",
        headers: {
          ...sessionHeaders(exchangeBody.session, cookies),
          "content-type": "application/json",
        },
        body: appendText,
      }),
    );

    expect(read.status).toBe(200);
    expect(append.status).toBe(200);
    expect(await append.clone().json()).toEqual(publicMessage("accepted public body"));
    const discussionRequests = relayRequests.slice(1);
    expect(discussionRequests).toHaveLength(2);
    expect(discussionRequests[0]!.method).toBe("GET");
    expect(discussionRequests[0]!.url).toBe(
      "http://relay.test/sync/link/discussion?cursor=abc&direction=newest-first&limit=17",
    );
    expect(discussionRequests[0]!.headers.get("authorization")).toBe(
      `LinkCapability ${CAP_ALPHA_1}`,
    );
    expect(discussionRequests[0]!.headers.get("x-dohc-link-profile-secret")).toBe(PROFILE_ALPHA);
    expect(discussionRequests[0]!.headers.get("x-dohc-relay-exchange-key")).toBeNull();
    expect(discussionRequests[1]!.method).toBe("POST");
    expect(discussionRequests[1]!.url).toBe("http://relay.test/sync/link/discussion");
    expect(discussionRequests[1]!.headers.get("authorization")).toBe(
      `LinkCapability ${CAP_ALPHA_1}`,
    );
    expect(discussionRequests[1]!.headers.get("x-dohc-link-profile-secret")).toBe(PROFILE_ALPHA);
    expect(discussionRequests[1]!.headers.get("x-dohc-relay-exchange-key")).toBe(relayKey);
    expect(await discussionRequests[1]!.text()).toBe(appendText);

    const browserText = [
      await exchanged.clone().text(),
      await read.clone().text(),
      await append.clone().text(),
      exchangeBody.session,
      ...[...logs.mock.calls, ...errors.mock.calls].flat().map(String),
    ].join("\n");
    for (const secret of [
      PROFILE_ALPHA,
      relayKey,
      CAP_ALPHA_1,
      SECRET_ALPHA,
      "grant-profile-sentinel",
    ]) {
      expect(browserText).not.toContain(secret);
    }
    for (const relayRequest of discussionRequests) {
      expect(relayRequest.url).not.toContain(PROFILE_ALPHA);
    }
  });

  it("refuses invalid append transports and session bindings before the relay", async () => {
    let now = 1_000;
    let discussionCalls = 0;
    const forwardedAppends: string[] = [];
    const handler = createShareWebHandler({
      relayUrl: "http://relay.test",
      relayExchangeKey: "discussion-relay-key",
      publicHosts: new Set([HOST]),
      nowMs: () => now,
      newSessionToken: () => Buffer.alloc(32, 51).toString("base64url"),
      newProfileSecret: () => PROFILE_ALPHA,
      fetchRelay: async (relayRequest) => {
        if (new URL(relayRequest.url).pathname === "/sync/link-exchange") {
          return Response.json({
            ok: true,
            grantId: "grant-validation",
            capabilityToken: CAP_ALPHA_1,
            capabilityExpiresAtMs: 2_701_000,
          });
        }
        discussionCalls += 1;
        forwardedAppends.push(await relayRequest.clone().text());
        return Response.json(publicMessage("accepted"));
      },
    });
    const exchanged = await handler(request("/api/exchange", exchange(SECRET_ALPHA)));
    const { session } = (await exchanged.clone().json()) as { session: string };
    const cookies = cookieHeader(cookiePair(exchanged), profileCookiePair(exchanged));
    const headers = {
      ...sessionHeaders(session, cookies),
      "content-type": "application/json",
    };
    const maximumBody = "🙂".repeat(2_000);
    const maximumText = JSON.stringify({
      body: maximumBody,
      claimedName: "🙂".repeat(40),
      idempotencyKey: '"'.repeat(64),
    });
    expect(Buffer.byteLength(maximumBody)).toBe(8_000);
    expect(Buffer.byteLength(maximumText)).toBeGreaterThan(8_000);
    const maximum = await handler(
      request("/api/view/discussion", {
        method: "POST",
        headers,
        body: maximumText,
      }),
    );
    expect(maximum.status).toBe(200);
    expect(discussionCalls).toBe(1);
    expect(forwardedAppends).toEqual([maximumText]);

    const oversizedText = JSON.stringify({
      body: "x".repeat(16 * 1_024),
      idempotencyKey: "oversized-transport",
    });
    expect(Buffer.byteLength(oversizedText)).toBeGreaterThan(16 * 1_024);
    const oversized = await handler(
      request("/api/view/discussion", {
        method: "POST",
        headers,
        body: oversizedText,
      }),
    );
    expect({ status: oversized.status, body: await oversized.text() }).toEqual({
      status: 404,
      body: shareWebRefusalBody,
    });
    expect(discussionCalls).toBe(1);

    const mismatchedSession = "mismatch1234";
    expect(mismatchedSession).not.toBe(session);
    const mismatched = await handler(
      request(`/api/view/discussion?session=${mismatchedSession}`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          body: "mismatched session",
          idempotencyKey: "mismatched-session",
        }),
      }),
    );
    expect({ status: mismatched.status, body: await mismatched.text() }).toEqual({
      status: 404,
      body: shareWebRefusalBody,
    });
    expect(discussionCalls).toBe(1);

    const invalidRequests = [
      request("/api/view/discussion", {
        method: "POST",
        headers,
        body: `${maximumText} trailing-garbage`,
      }),
      request("/api/view/discussion", {
        method: "POST",
        headers,
        body: "{not-json",
      }),
      request("/api/view/discussion", {
        method: "POST",
        headers,
        body: "[]",
      }),
      request("/api/view/discussion", {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "missing key" }),
      }),
      ...[
        "authorId",
        "principalId",
        "linkGrantId",
        "provenance",
        "attachment",
        "reaction",
        "decision",
        "anchor",
        "markupMode",
        "urlMetadata",
      ].map((field) =>
        request("/api/view/discussion", {
          method: "POST",
          headers,
          body: JSON.stringify({
            body: "closed body",
            idempotencyKey: `forged-${field}`,
            [field]: `forged-${field}`,
          }),
        }),
      ),
      request("/api/view/discussion", {
        method: "PUT",
        headers,
        body: JSON.stringify({ body: "wrong method", idempotencyKey: "wrong-method" }),
      }),
      request("/api/view/discussion", {
        method: "POST",
        headers: {
          ...headers,
          "x-dohc-link-session": "wrongsession",
        },
        body: JSON.stringify({ body: "wrong session", idempotencyKey: "wrong-session" }),
      }),
    ];
    for (const invalidRequest of invalidRequests) {
      const refusal = await handler(invalidRequest);
      expect({ status: refusal.status, body: await refusal.text() }).toEqual({
        status: 404,
        body: shareWebRefusalBody,
      });
      expectSecurityHeaders(refusal);
      expect(refusal.headers.get("cache-control")).toBe("private, no-store");
    }
    expect(discussionCalls).toBe(1);

    now = 2_701_000 + LINK_SESSION_RENEWAL_GRACE_MS + 1;
    const stale = await handler(
      request("/api/view/discussion", {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "stale", idempotencyKey: "stale-session" }),
      }),
    );
    expect({ status: stale.status, body: await stale.text() }).toEqual({
      status: 404,
      body: shareWebRefusalBody,
    });
    expect(discussionCalls).toBe(1);
  });

  it("posts only from the viewer page with the link's session header", async () => {
    const forwarded: string[] = [];
    const handler = createShareWebHandler({
      relayUrl: "http://relay.test",
      relayExchangeKey: "discussion-relay-key",
      publicHosts: new Set([HOST]),
      nowMs: () => 1_000,
      newSessionToken: () => Buffer.alloc(32, 52).toString("base64url"),
      newProfileSecret: () => PROFILE_ALPHA,
      fetchRelay: async (relayRequest) => {
        if (new URL(relayRequest.url).pathname === "/sync/link-exchange") {
          return Response.json({
            ok: true,
            grantId: "grant-viewer-origin",
            capabilityToken: CAP_ALPHA_1,
            capabilityExpiresAtMs: 2_701_000,
          });
        }
        forwarded.push(await relayRequest.clone().text());
        return Response.json(publicMessage("accepted"));
      },
    });
    const { session, cookies } = await discussionSession(handler);
    const post = (changed: Record<string, string | null>, query = "") => {
      const headers = new Headers({
        ...sessionHeaders(session, cookies),
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      });
      for (const [name, value] of Object.entries(changed)) {
        if (value === null) headers.delete(name);
        else headers.set(name, value);
      }
      return handler(
        request(`/api/view/discussion${query}`, {
          method: "POST",
          headers,
          body: JSON.stringify({ body: "Hi", idempotencyKey: "viewer-origin" }),
        }),
      );
    };

    for (const [changed, query] of [
      [{ origin: "https://other.test" }, ""],
      [{ origin: `https://sibling.${HOST}` }, ""],
      [{ origin: null }, ""],
      [{ "sec-fetch-site": "cross-site" }, ""],
      [{ "sec-fetch-site": "same-site" }, ""],
      [{ "content-type": "text/plain" }, ""],
      [{ "content-type": null }, ""],
      [{ "x-dohc-link-session": null }, `?session=${session}`],
      [{}, `?session=${session}`],
    ] as Array<[Record<string, string | null>, string]>) {
      const refusal = await post(changed, query);
      expect(
        { status: refusal.status, body: await refusal.text() },
        JSON.stringify({ changed, query }),
      ).toEqual({ status: 404, body: shareWebRefusalBody });
    }
    expect(forwarded).toEqual([]);

    // The viewer page sends its own origin; an older browser may send no fetch-site header.
    for (const changed of [{}, { "sec-fetch-site": null }] as Array<
      Record<string, string | null>
    >) {
      expect((await post(changed)).status, JSON.stringify(changed)).toBe(200);
    }
    expect(forwarded).toHaveLength(2);
  });
});

describe("share-web handoff adapter", () => {
  async function exchangedSession(options: {
    fetchRelay: (request: Request) => Promise<Response>;
    nowMs?: () => number;
    publicRelayUrl?: string;
  }): Promise<{
    handler: ReturnType<typeof createShareWebHandler>;
    discriminator: string;
    cookie: string;
  }> {
    const handler = createShareWebHandler({
      relayUrl: "http://relay.test",
      relayExchangeKey: HANDOFF_EXCHANGE_KEY,
      publicHosts: new Set([HOST]),
      fetchRelay: async (relayRequest) => {
        if (new URL(relayRequest.url).pathname === "/sync/link-exchange") {
          return Response.json({
            ok: true,
            grantId: "grant-handoff",
            capabilityToken: CAP_ALPHA_1,
            capabilityExpiresAtMs: 2_701_000,
          });
        }
        return await options.fetchRelay(relayRequest);
      },
      nowMs: options.nowMs ?? (() => 1_000),
      newSessionToken: () => Buffer.alloc(32, 41).toString("base64url"),
      ...(options.publicRelayUrl ? { publicRelayUrl: options.publicRelayUrl } : {}),
    });
    const exchanged = await handler(request("/api/exchange", exchange(SECRET_ALPHA)));
    expect(exchanged.status).toBe(200);
    const body = (await exchanged.json()) as { session: string };
    return {
      handler,
      discriminator: body.session,
      cookie: cookiePair(exchanged),
    };
  }

  async function generic(response: Response, status: 404 | 429 | 503): Promise<void> {
    expect({ status: response.status, body: await response.text() }).toEqual({
      status,
      body: shareWebRefusalBody,
    });
  }

  function handoffHeaders(discriminator: string, cookie: string): Record<string, string> {
    return {
      cookie,
      "x-dohc-link-session": discriminator,
    };
  }

  it("requires an allowed Host, viewer cookie, and explicit handoff session header", async () => {
    let now = 1_000;
    let mintCalls = 0;
    const upstreamSecret = Buffer.alloc(32, 51).toString("base64url");
    const state = await exchangedSession({
      nowMs: () => now,
      fetchRelay: async (relayRequest) => {
        expect(new URL(relayRequest.url).pathname).toBe("/sync/link-handoff");
        mintCalls += 1;
        return new Response(
          JSON.stringify({ ok: false, code: HANDOFF_CODE, secret: upstreamSecret }),
          { status: 404 },
        );
      },
    });
    const headers = handoffHeaders(state.discriminator, state.cookie);

    const failures = [
      await state.handler(
        request("/api/handoff", {
          method: "POST",
          headers: { "x-dohc-link-session": state.discriminator },
        }),
      ),
      await state.handler(
        request("/api/handoff", { method: "POST", headers: { cookie: state.cookie } }),
      ),
      await state.handler(
        request(`/api/handoff?session=${state.discriminator}`, {
          method: "POST",
          headers: { cookie: state.cookie },
        }),
      ),
      await state.handler(
        request("/api/handoff", {
          method: "POST",
          headers: { cookie: state.cookie, "x-dohc-link-session": "wrongsession" },
        }),
      ),
      await state.handler(
        new Request("https://evil.example/api/handoff", {
          method: "POST",
          headers: { host: "evil.example", ...headers },
        }),
      ),
      await state.handler(request("/api/handoff", { method: "POST", headers })),
    ];

    now = 2_701_000 + LINK_SESSION_RENEWAL_GRACE_MS + 1;
    failures.push(await state.handler(request("/api/handoff", { method: "POST", headers })));

    for (const failure of failures) {
      const text = await failure.clone().text();
      expect(text).not.toContain(HANDOFF_CODE);
      expect(text).not.toContain(upstreamSecret);
      await generic(failure, 404);
    }
    expect(mintCalls).toBe(1);
  });

  it("refuses malformed handoff mints opaquely and exposes nothing from them", async () => {
    const attempts: Array<() => Response> = [
      () => new Response("not-json", { status: 200 }),
      () => Response.json({ ok: false, code: HANDOFF_CODE, expiresAtMs: 301_000 }),
      () => Response.json({ ok: true, code: "short", expiresAtMs: 301_000 }),
      () => Response.json({ ok: true, code: HANDOFF_CODE, expiresAtMs: 1_000 }),
      () => Response.json({ ok: true, code: HANDOFF_CODE, expiresAtMs: 301_000.5 }),
      () =>
        Response.json({
          ok: true,
          code: HANDOFF_CODE,
          expiresAtMs: Number.MAX_SAFE_INTEGER + 1,
        }),
    ];
    let attempt = 0;
    const state = await exchangedSession({
      fetchRelay: async () => attempts[attempt++]!(),
    });
    const headers = handoffHeaders(state.discriminator, state.cookie);
    for (let index = 0; index < attempts.length; index += 1) {
      await generic(await state.handler(request("/api/handoff", { method: "POST", headers })), 404);
    }
  });
});

describe("public Edit release isolation", () => {
  it("does not create a browser session from an enabled relay when this viewer is closed", async () => {
    const handle = createShareWebHandler({
      relayUrl: "https://relay.example.test",
      publicHosts: new Set([HOST]),
      fetchRelay: async () =>
        Response.json({
          grantId: "grant-edit",
          access: "edit",
          capabilityToken: CAP_ALPHA_1,
          capabilityExpiresAtMs: Date.now() + 60_000,
        }),
    });
    const result = await handle(request("/api/exchange", exchange(SECRET_ALPHA)));
    expect(result.status).toBe(404);
    expect(result.headers.get("set-cookie")).toBeNull();
  });
});

describe("link relay JSON lifecycle", () => {
  async function stateFor(
    phase: "exchange" | "refresh" | "handoff",
    relay: (request: Request) => Promise<Response>,
  ) {
    let now = 1_000;
    let initialExchange = phase !== "exchange";
    const capabilities: string[] = [];
    const sessionValue = {
      ok: true,
      grantId: "grant-json-bounds",
      capabilityToken: CAP_ALPHA_1,
      capabilityExpiresAtMs: 2_701_000,
    };
    const target = `/sync/link-${phase}`;
    const handler = createShareWebHandler({
      relayUrl: "http://relay.test",
      publicHosts: new Set([HOST]),
      relayTimeoutMs: 250,
      nowMs: () => now,
      fetchRelay: async (relayRequest) => {
        const path = new URL(relayRequest.url).pathname;
        if (path === "/sync/link-exchange" && initialExchange) {
          initialExchange = false;
          return Response.json(sessionValue);
        }
        if (path === target) return relay(relayRequest);
        expect(path).toBe("/sync/link/share");
        capabilities.push(relayRequest.headers.get("authorization")!);
        return Response.json({ ok: true, access: "view" });
      },
    });
    let headers: Record<string, string> = {};
    if (phase !== "exchange") {
      const exchanged = await handler(request("/api/exchange", exchange(SECRET_ALPHA)));
      const { session } = (await exchanged.json()) as { session: string };
      headers = { cookie: cookiePair(exchanged), "x-dohc-link-session": session };
    }
    if (phase === "refresh") now = 901_001;
    return {
      call: (signal?: AbortSignal) =>
        handler(
          phase === "exchange"
            ? request("/api/exchange", { ...exchange(SECRET_ALPHA), signal })
            : request(phase === "refresh" ? "/api/view/meta" : "/api/handoff", {
                method: phase === "refresh" ? "GET" : "POST",
                headers,
                signal,
              }),
        ),
      value:
        phase === "handoff"
          ? { ok: true, code: HANDOFF_CODE, expiresAtMs: 901_000 }
          : { ...sessionValue, capabilityToken: CAP_ALPHA_2, capabilityExpiresAtMs: 3_601_001 },
      capabilities,
    };
  }

  it.each(["exchange", "refresh", "handoff"] as const)(
    "bounds %s JSON before accepting a valid oversized body",
    async (phase) => {
      let cancelled = 0,
        pulls = 0;
      const state = await stateFor(
        phase,
        async () =>
          new Response(
            new ReadableStream(
              {
                pull(controller) {
                  pulls++;
                  if (pulls === 1)
                    controller.enqueue(new TextEncoder().encode(JSON.stringify(state.value)));
                  else if (pulls === 2)
                    controller.enqueue(new Uint8Array(2 * 1024 * 1024).fill(32));
                  else controller.close();
                },
                cancel() {
                  cancelled++;
                },
              },
              { highWaterMark: 0 },
            ),
            { headers: { "content-type": "application/json" } },
          ),
      );
      const answer = await state.call();
      expect(cancelled).toBe(1);
      expect(pulls).toBe(2);
      expect(answer.headers.has("set-cookie")).toBe(false);
      expect(answer.status).toBe(phase === "refresh" ? 200 : 404);
      if (phase === "refresh")
        expect(state.capabilities).toEqual([`LinkCapability ${CAP_ALPHA_1}`]);
    },
  );
});

it("serves account deletion only on its internal host with the correct key", async () => {
  const invalidate = vi.fn(),
    secret = "internal-share-web-key-at-least-thirty-two-bytes";
  const handle = createShareWebHandler({
    relayUrl: "http://relay.test",
    relayExchangeKey: secret,
    publicHosts: new Set([HOST]),
    internalHosts: new Set(["share-web:1790"]),
    deleteAccountGateways: invalidate,
  });
  const call = (host: string, key?: string) =>
    handle(
      new Request("http://share-web:1790" + ACCOUNT_DELETION_PATH, {
        method: "POST",
        headers: {
          host,
          "content-type": "application/json",
          ...(key ? { [ACCOUNT_DELETION_KEY_HEADER]: key } : {}),
        },
        body: JSON.stringify({
          userId: "deleted",
          workspaceIds: ["owned"],
          grantIds: [],
          publicationIds: [],
        }),
      }),
    );
  expect((await call("share-web:1790")).status).toBe(404);
  expect((await call("share-web:1790", "wrong")).status).toBe(404);
  expect((await call(HOST, accountDeletionKey(secret))).status).toBe(404);
  expect((await call("app.example.test", accountDeletionKey(secret))).status).toBe(404);
  expect(invalidate).not.toHaveBeenCalled();
  expect((await call("share-web:1790", accountDeletionKey(secret))).status).toBe(200);
  expect(invalidate).toHaveBeenCalledWith("deleted", ["owned"]);
});

describe("share-web HTTP compression, BREACH allowlist, Undici proxy safety, and static cache", () => {
  it("enforces BREACH-safe compression allowlist and rejects auth, token, launch, and Set-Cookie responses", () => {
    const check = (method: string, path: string, response?: Response) => {
      const url = new URL(`https://${HOST}${path}`);
      return isCompressibleShareWebResponse(url, new Request(url, { method }), response);
    };

    for (const [method, path] of [
      ["GET", "/l/abc123"],
      ["POST", "/mcp/s/secret123"],
      ["GET", "/mcp/agent/ws1"],
      ["GET", "/api/view/meta"],
      ["GET", "/api/view/current"],
      ["GET", "/api/view/log"],
      ["GET", "/api/view/discussion"],
      ["GET", "/api/view/discussion/activity"],
      ["GET", "/api/view/chat/channels"],
      ["GET", "/api/view/chat/messages"],
      ["GET", "/api/named-chat/channels"],
      ["GET", "/api/named-chat/messages"],
      ["POST", "/api/named/collections"],
      ["POST", "/api/live/named-documents"],
      ["GET", "/api/apps"],
      ["GET", "/api/apps/source"],
      ["POST", "/backend"],
      ["POST", "/collection"],
    ] as const) {
      expect(check(method, path), `ALLOW ${method} ${path}`).toBe(true);
    }

    for (const [method, path] of [
      ["POST", "/oauth/token"],
      ["GET", "/oauth/authorize"],
      ["POST", "/api/exchange"],
      ["POST", "/api/handoff"],
      ["GET", "/api/account/session"],
      ["POST", "/api/account/sign-in"],
      ["POST", "/api/apps/launch"],
      ["POST", "/api/apps/phone-launch"],
      ["GET", "/bootstrap"],
      ["POST", "/api/live/named-ticket"],
      ["POST", "/api/live/link-ticket"],
      ["POST", "/api/live/member-open"],
      ["POST", "/api/live/owner-open"],
      ["POST", "/api/live/named-session"],
      ["GET", `/api/view/blob/${"a".repeat(64)}`],
      // Static viewer routes pre-compress inside serveViewer instead of dynamic response buffering.
      ["GET", "/s"],
      ["GET", "/s/assets/index-AbC12_-9.js"],
      ["GET", "/join"],
      ["GET", "/workspaces"],
    ] as const) {
      expect(check(method, path), `DENY ${method} ${path}`).toBe(false);
    }

    expect(
      check(
        "GET",
        "/api/view/meta",
        new Response("{}", { headers: { "set-cookie": "dohc_share_x=1" } }),
      ),
    ).toBe(false);
  });

  it("strips Undici decoded content-encoding and content-length headers cleanly when proxying compressed relay answers", async () => {
    const largeDiscussion = {
      messages: Array.from({ length: 80 }, (_, i) => ({
        id: `msg-${i}`,
        body: `Discussion entry ${i} with repeated content for high compression ratio.`,
      })),
    };
    const relayServer = serveFetchHandler({
      compress: () => true,
      maxBodyBytes: () => 64 * 1024,
      oversized: () => new Response(null, { status: 413 }),
      failure: () => new Response(null, { status: 500 }),
      handler: async (req) => {
        const { pathname } = new URL(req.url);
        if (pathname === "/sync/link-exchange") {
          return Response.json({
            ok: true,
            grantId: "grant-undici",
            capabilityToken: CAP_ALPHA_1,
            capabilityExpiresAtMs: 9_999_999_999_000,
          });
        }
        if (pathname === "/sync/link/discussion") {
          return Response.json(largeDiscussion);
        }
        return new Response(null, { status: 404 });
      },
    });
    await new Promise<void>((resolve) => relayServer.listen(0, "127.0.0.1", resolve));
    const relayPort = (relayServer.address() as AddressInfo).port;
    const app = createShareWebApplication({
      relayUrl: `http://127.0.0.1:${relayPort}`,
      publicRelayUrl: `http://127.0.0.1:${relayPort}`,
      publicHosts: new Set([HOST]),
      nowMs: () => 1_000,
      newSessionToken: () => Buffer.alloc(32, 61).toString("base64url"),
      newProfileSecret: () => PROFILE_ALPHA,
    });
    const shareWebServer = serveFetchHandler({
      handler: app.handle,
      compress: isCompressibleShareWebResponse,
      maxBodyBytes: () => 64 * 1024,
      oversized: () => new Response(null, { status: 413 }),
      failure: () => new Response(null, { status: 500 }),
    });
    await new Promise<void>((resolve) => shareWebServer.listen(0, "127.0.0.1", resolve));
    const swPort = (shareWebServer.address() as AddressInfo).port;
    const rawReq = (method: string, path: string, headers: Record<string, string>, body?: string) =>
      new Promise<{
        status: number;
        headers: Record<string, string | string[] | undefined>;
        body: Buffer;
      }>((resolve, reject) => {
        const req = httpRequest(
          `http://127.0.0.1:${swPort}${path}`,
          { method, headers: { host: HOST, ...headers } },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: Buffer.concat(chunks),
              }),
            );
          },
        ).on("error", reject);
        if (body !== undefined) req.write(body);
        req.end();
      });

    try {
      const exch = await rawReq(
        "POST",
        "/api/exchange",
        {
          "content-type": "application/json",
          [SHARE_WEB_API_VERSION_HEADER]: String(SHARE_WEB_API_VERSION),
        },
        JSON.stringify({ secret: SECRET_ALPHA }),
      );
      expect(exch.status).toBe(200);
      expect(exch.headers["content-encoding"]).toBeUndefined();
      const { session } = JSON.parse(exch.body.toString("utf8")) as { session: string };
      const setCookies = exch.headers["set-cookie"] ?? [];
      const cookieHeader = (Array.isArray(setCookies) ? setCookies : [setCookies])
        .map((c) => c.split(";", 1)[0]!)
        .join("; ");

      // 1. Identity client: upstream relay sent compressed body decoded by Undici; share-web must
      //    strip stale content-encoding & compressed content-length so no mismatch or truncation occurs!
      const discRaw = await rawReq("GET", "/api/view/discussion", {
        cookie: cookieHeader,
        "x-dohc-link-session": session,
        "accept-encoding": "identity",
        [SHARE_WEB_API_VERSION_HEADER]: String(SHARE_WEB_API_VERSION),
      });
      expect(discRaw.status).toBe(200);
      expect(discRaw.headers["content-encoding"]).toBeUndefined();
      expect(JSON.parse(discRaw.body.toString("utf8"))).toEqual(largeDiscussion);

      // 2. Zstd client: share-web re-compresses cleanly with matching content-length
      const disc = await rawReq("GET", "/api/view/discussion", {
        cookie: cookieHeader,
        "x-dohc-link-session": session,
        "accept-encoding": "zstd, br, gzip",
        [SHARE_WEB_API_VERSION_HEADER]: String(SHARE_WEB_API_VERSION),
      });
      expect(disc.status).toBe(200);
      expect(disc.headers["content-encoding"]).toBe("zstd");
      expect(Number(disc.headers["content-length"])).toBe(disc.body.byteLength);
      expect(JSON.parse(zstdDecompressSync(disc.body).toString("utf8"))).toEqual(largeDiscussion);
    } finally {
      await Promise.all([
        new Promise<void>((r) => {
          shareWebServer.closeAllConnections();
          shareWebServer.close(() => r());
        }),
        new Promise<void>((r) => {
          relayServer.closeAllConnections();
          relayServer.close(() => r());
        }),
      ]);
    }
  });

  it("proxies weak-aware ETag/304 with private, no-cache on view meta/current/blob and fails closed on revoke", async () => {
    const blobSha = "b".repeat(64);
    const blobBytes = Buffer.from("# Shared document\n".repeat(40), "utf8");
    const currentPayload = {
      ok: true,
      access: "view",
      files: Array.from({ length: 20 }, (_, i) => ({
        path: `notes/note-${i}.md`,
        blobSha256: blobSha,
        contentKind: "text",
      })),
      nextCursor: 20,
      epochLogFloor: 0,
    };
    const metaPayload = {
      ok: true,
      access: "view",
      subjectName: "Team handbook ".repeat(40),
      effectiveSelector: { paths: ["notes"], versionId: null, access: "view" },
      lastSettledAtMs: 1_000,
      lastSettledKnown: true,
    };
    const etagOf = (b: Buffer) => `"${Buffer.from(b).byteLength.toString(16).padStart(64, "a")}"`;
    const metaBytes = Buffer.from(JSON.stringify(metaPayload), "utf8");
    const currentBytes = Buffer.from(JSON.stringify(currentPayload), "utf8");
    const metaEtag = etagOf(metaBytes);
    const currentEtag = etagOf(currentBytes);
    const blobEtag = `"${blobSha}"`;
    let revoked = false;
    let now = 1_000;

    const relayServer = serveFetchHandler({
      compress: (url) => !url.pathname.includes("/blobs/"),
      maxBodyBytes: () => 64 * 1024,
      oversized: () => new Response(null, { status: 413 }),
      failure: () => new Response(null, { status: 500 }),
      handler: async (req) => {
        const { pathname } = new URL(req.url);
        if (pathname === "/sync/link-exchange") {
          return Response.json({
            ok: true,
            grantId: "grant-etag",
            capabilityToken: CAP_ALPHA_1,
            capabilityExpiresAtMs: 2_701_000,
          });
        }
        if (pathname === "/sync/link-refresh") {
          return Response.json({
            ok: true,
            grantId: "grant-etag",
            capabilityToken: CAP_ALPHA_2,
            capabilityExpiresAtMs: 3_700_000,
          });
        }
        if (revoked) return new Response(null, { status: 404 });
        const inm = req.headers.get("if-none-match");
        const match = (etag: string) => inm === etag || inm === `W/${etag}`;
        if (pathname === "/sync/link/share") {
          if (match(metaEtag))
            return new Response(null, {
              status: 304,
              headers: {
                etag: metaEtag,
                "cache-control": "private, no-cache",
                vary: "Accept-Encoding",
              },
            });
          return new Response(metaBytes, {
            headers: {
              "content-type": "application/json",
              etag: metaEtag,
              "cache-control": "private, no-cache",
            },
          });
        }
        if (pathname === "/sync/link/current") {
          if (match(currentEtag))
            return new Response(null, {
              status: 304,
              headers: {
                etag: currentEtag,
                "cache-control": "private, no-cache",
                vary: "Accept-Encoding",
              },
            });
          return new Response(currentBytes, {
            headers: {
              "content-type": "application/json",
              etag: currentEtag,
              "cache-control": "private, no-cache",
            },
          });
        }
        if (pathname === `/sync/link/blobs/${blobSha}`) {
          if (match(blobEtag))
            return new Response(null, {
              status: 304,
              headers: { etag: blobEtag, "cache-control": "private, no-cache" },
            });
          return new Response(blobBytes, {
            headers: {
              "content-type": "application/octet-stream",
              etag: blobEtag,
              "cache-control": "private, no-cache",
            },
          });
        }
        return new Response(null, { status: 404 });
      },
    });
    await new Promise<void>((resolve) => relayServer.listen(0, "127.0.0.1", resolve));
    const relayPort = (relayServer.address() as AddressInfo).port;
    const app = createShareWebApplication({
      relayUrl: `http://127.0.0.1:${relayPort}`,
      publicRelayUrl: `http://127.0.0.1:${relayPort}`,
      publicHosts: new Set([HOST]),
      nowMs: () => now,
      newSessionToken: () => Buffer.alloc(32, 62).toString("base64url"),
      newProfileSecret: () => PROFILE_ALPHA,
    });
    const shareWebServer = serveFetchHandler({
      handler: app.handle,
      compress: isCompressibleShareWebResponse,
      maxBodyBytes: () => 64 * 1024,
      oversized: () => new Response(null, { status: 413 }),
      failure: () => new Response(null, { status: 500 }),
    });
    await new Promise<void>((resolve) => shareWebServer.listen(0, "127.0.0.1", resolve));
    const swPort = (shareWebServer.address() as AddressInfo).port;
    const rawReq = (method: string, path: string, headers: Record<string, string>, body?: string) =>
      new Promise<{
        status: number;
        headers: Record<string, string | string[] | undefined>;
        body: Buffer;
      }>((resolve, reject) => {
        const req = httpRequest(
          `http://127.0.0.1:${swPort}${path}`,
          { method, headers: { host: HOST, ...headers } },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: Buffer.concat(chunks),
              }),
            );
          },
        ).on("error", reject);
        if (body !== undefined) req.write(body);
        req.end();
      });

    try {
      const exch = await rawReq(
        "POST",
        "/api/exchange",
        {
          "content-type": "application/json",
          [SHARE_WEB_API_VERSION_HEADER]: String(SHARE_WEB_API_VERSION),
        },
        JSON.stringify({ secret: SECRET_ALPHA }),
      );
      expect(exch.status).toBe(200);
      expect(exch.headers["cache-control"]).toBe("private, no-store");
      const { session } = JSON.parse(exch.body.toString("utf8")) as { session: string };
      const setCookies = exch.headers["set-cookie"] ?? [];
      const cookies = (Array.isArray(setCookies) ? setCookies : [setCookies])
        .map((c) => c.split(";", 1)[0]!)
        .join("; ");
      const base = {
        cookie: cookies,
        "x-dohc-link-session": session,
        [SHARE_WEB_API_VERSION_HEADER]: String(SHARE_WEB_API_VERSION),
      };

      // Compressed 200 on meta & current produces weak W/"..." ETag and private, no-cache;
      // sending that weak ETag back yields 304 Not Modified with empty body.
      for (const path of ["/api/view/meta", "/api/view/current"]) {
        const cold = await rawReq("GET", path, { ...base, "accept-encoding": "zstd, br, gzip" });
        expect(cold.status, path).toBe(200);
        expect(cold.headers["content-encoding"]).toBe("zstd");
        expect(cold.headers["cache-control"]).toBe("private, no-cache");
        const wireEtag = String(cold.headers["etag"]);
        expect(wireEtag.startsWith('W/"'), `${path} weak etag`).toBe(true);

        // Identity client still gets clean decompressed body with no stale encoding/length
        const coldId = await rawReq("GET", path, { ...base, "accept-encoding": "identity" });
        expect(coldId.status).toBe(200);
        expect(coldId.headers["content-encoding"]).toBeUndefined();
        expect(JSON.parse(coldId.body.toString("utf8"))).toEqual(
          path === "/api/view/meta" ? metaPayload : currentPayload,
        );

        const warm = await rawReq("GET", path, {
          ...base,
          "accept-encoding": "zstd, br, gzip",
          "if-none-match": wireEtag,
        });
        expect(warm.status, `warm ${path}`).toBe(304);
        expect(warm.headers["cache-control"]).toBe("private, no-cache");
        expect(warm.headers["vary"]).toBe("Accept-Encoding");
        expect(warm.headers["content-security-policy"]).toBe(SHARE_WEB_CSP);
        expect(warm.body.byteLength).toBe(0);
      }

      // Blob returns strong ETag + private, no-cache and 304 on match, plus preserves renewed Set-Cookie.
      const blobCold = await rawReq("GET", `/api/view/blob/${blobSha}`, base);
      expect(blobCold.status).toBe(200);
      expect(blobCold.headers["etag"]).toBe(blobEtag);
      expect(blobCold.headers["cache-control"]).toBe("private, no-cache");
      expect(blobCold.body).toEqual(blobBytes);

      now = 1_000_000; // Inside renewal window so 304 must still carry Set-Cookie
      const blobWarm = await rawReq("GET", `/api/view/blob/${blobSha}`, {
        ...base,
        "if-none-match": blobEtag,
      });
      expect(blobWarm.status).toBe(304);
      expect(blobWarm.headers["etag"]).toBe(blobEtag);
      expect(blobWarm.headers["cache-control"]).toBe("private, no-cache");
      expect(blobWarm.headers["set-cookie"]).toBeDefined();
      expect(blobWarm.body.byteLength).toBe(0);

      // Revoked link fails closed with 404 + private, no-store even with matching If-None-Match.
      revoked = true;
      for (const [path, etag] of [
        ["/api/view/current", currentEtag],
        [`/api/view/blob/${blobSha}`, blobEtag],
        ["/api/view/meta", metaEtag],
      ] as const) {
        const res = await rawReq("GET", path, { ...base, "if-none-match": etag });
        expect(res.status, `revoked ${path}`).toBe(404);
        expect(res.headers["cache-control"]).toBe("private, no-store");
      }
    } finally {
      await Promise.all([
        new Promise<void>((r) => {
          shareWebServer.closeAllConnections();
          shareWebServer.close(() => r());
        }),
        new Promise<void>((r) => {
          relayServer.closeAllConnections();
          relayServer.close(() => r());
        }),
      ]);
    }
  });
});
