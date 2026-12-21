import {
  accountDeletionKey,
  ACCOUNT_DELETION_PATH,
  ACCOUNT_DELETION_KEY_HEADER,
} from "@dohc/security-contract/account-deletion";
import { afterEach, describe, expect, it, vi } from "vitest";
import { linkRefusalBody } from "@dohc/security-contract/link-refusal";
import {
  createShareWebApplication,
  type CreateShareWebApplicationOptions,
  DirectMcpSessionStore,
  isCompressibleShareWebResponse,
  LINK_SESSION_RENEWAL_GRACE_MS,
  SHARE_WEB_CSP,
  shareWebRefusalBody,
  ShareWebSessionStore,
} from "./server";

const HOST = "share.example.test";
const CAP_ALPHA_1 = Buffer.alloc(32, 1).toString("base64url");
const CAP_ALPHA_2 = Buffer.alloc(32, 2).toString("base64url");
const SECRET_ALPHA = Buffer.alloc(32, 11).toString("base64url");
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

function expectSecurityHeaders(response: Response): void {
  expect(response.headers.get("content-security-policy")).toBe(SHARE_WEB_CSP);
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("share-web sessions", () => {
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

describe("share-web protected discussion proxy", () => {
  const MAX_RELAY_RESPONSE_BYTES = 2 * 1024 * 1024;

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
});

describe("ShareWebSessionStore and DirectMcpSessionStore", () => {
  it("preserves largest-grant tie-breaking by oldest surviving session, renewal, and grant deletion", () => {
    const store = new ShareWebSessionStore(4);
    const make = (grantId: string, discriminator: string, expiresAtMs: number) => ({
      discriminator,
      grantId,
      capabilityToken: `cap-${discriminator}`,
      expiresAtMs,
      createdAtMs: 1_000,
    });
    store.set("t1", make("g-a", "d1", 10_000), 1_000);
    store.set("t2", make("g-b", "d2", 10_000), 1_000);
    store.set("t3", make("g-a", "d3", 10_000), 1_000);
    store.set("t4", make("g-b", "d4", 10_000), 1_000);
    // Both g-a and g-b hold 2 sessions; g-a has the oldest surviving session (t1).
    store.set("t5", make("g-c", "d5", 10_000), 1_000);
    expect(store.get("d1", "t1", 1_000)).toBeNull();
    expect(store.get("d2", "t2", 1_000)).not.toBeNull();

    // Renew t3 past t2's expiry; advancing past t2's grace prunes t2 but keeps t3.
    expect(store.replaceCapability("d3", "t3", "cap-d3", "cap-d3-v2", 500_000)).not.toBeNull();
    const afterExpiry = 10_000 + LINK_SESSION_RENEWAL_GRACE_MS + 1;
    store.set("t6", make("g-d", "d6", afterExpiry + 10_000), afterExpiry);
    expect(store.get("d2", "t2", afterExpiry)).toBeNull();
    expect(store.get("d3", "t3", afterExpiry)?.capabilityToken).toBe("cap-d3-v2");

    // deleteGrants removes all sessions for the named grant only.
    store.deleteGrants(["g-a"]);
    expect(store.get("d3", "t3", afterExpiry)).toBeNull();
    expect(store.get("d6", "t6", afterExpiry)).not.toBeNull();
  });

  it("refreshes DirectMcpSessionStore LRU order on get() and handles idle expiry and clock rollback", () => {
    const store = new DirectMcpSessionStore();
    const make = (id: string, grantId: string, ip: string, nowMs: number) => ({
      id,
      secretHash: `hash-${id}`,
      clientIpHash: ip,
      discriminator: `disc-${id}`,
      grantId,
      capabilityToken: `cap-${id}`,
      // Keep hard expiry well past the 30-minute idle timeout so pruning relies on idleHeap.
      expiresAtMs: nowMs + 2 * 60 * 60 * 1_000,
      profileSecret: `prof-${id}`,
      lastUsedAtMs: nowMs,
      inFlight: 0,
      idleWaiters: new Set<() => void>(),
    });
    store.set(make("s1", "g1", "ip1", 1_000), 1_000);
    store.set(make("s2", "g1", "ip1", 1_000), 1_000);
    // Touch s1 so s2 becomes oldest in both global and grant/IP sets.
    expect(store.get("s1", "hash-s1", 2_000)).not.toBeNull();
    // Advance past idle timeout for s2 (lastUsed=1_000) but not s1 (lastUsed=2_000).
    const idleCutoff = 1_000 + 30 * 60 * 1_000 + 1;
    store.set(make("s3", "g2", "ip2", idleCutoff), idleCutoff);
    // Query below the idle cutoff to prove set() eagerly pruned s2 (rather than get() lazily expiring it).
    expect(store.get("s2", "hash-s2", 1_600)).toBeNull();
    expect(store.get("s1", "hash-s1", idleCutoff)).not.toBeNull();
    store.deleteGrants(["g1"]);
    expect(store.get("s1", "hash-s1", idleCutoff)).toBeNull();
    expect(store.get("s3", "hash-s3", idleCutoff)).not.toBeNull();

    // Clock step-back between set() calls: rb2 has an older lastUsedAtMs behind rb1,
    // and idleHeap must eagerly prune rb2 at rbCutoff while preserving rb1.
    const rollbackStore = new DirectMcpSessionStore();
    rollbackStore.set(make("rb1", "g1", "ip1", 2_000), 2_000);
    rollbackStore.set(make("rb2", "g1", "ip1", 1_500), 1_500);
    const rbCutoff = 1_500 + 30 * 60 * 1_000 + 1;
    rollbackStore.set(make("rb3", "g2", "ip2", rbCutoff), rbCutoff);
    expect(rollbackStore.get("rb2", "hash-rb2", 1_600)).toBeNull();
    expect(rollbackStore.get("rb1", "hash-rb1", rbCutoff)).not.toBeNull();

    // Clock step-back between get() touch and set() also eagerly prunes expired tail sessions.
    const touchRollback = new DirectMcpSessionStore();
    touchRollback.set(make("tr1", "g1", "ip1", 1_000), 1_000);
    expect(touchRollback.get("tr1", "hash-tr1", 2_000)).not.toBeNull();
    touchRollback.set(make("tr2", "g1", "ip1", 1_500), 1_500);
    touchRollback.set(make("tr3", "g2", "ip2", rbCutoff), rbCutoff);
    expect(touchRollback.get("tr2", "hash-tr2", 1_600)).toBeNull();
    expect(touchRollback.get("tr1", "hash-tr1", rbCutoff)).not.toBeNull();
  });
});
