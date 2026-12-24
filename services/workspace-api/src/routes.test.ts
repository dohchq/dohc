import { describe, expect, it, vi } from "vitest";
import { ACCOUNT_CSS_PATH, ACCOUNT_JS_PATH } from "./assets";
import type { ServerDescriptor } from "./config";
import { createCrashReportIntake } from "./crashReports";
import type { ReadinessReport } from "./readiness";
import { AUTH_BODY_MAX_BYTES, createRouter, type AuthGateway, type RouterOptions } from "./routes";

const ORIGIN = "https://auth.example.com";
const SHARE = "https://share.example.com";

const READY: ReadinessReport = { ok: true, database: "ok", schema: "ok", missingTables: [] };
const DESCRIPTOR: ServerDescriptor = {
  authUrl: ORIGIN,
  relayUrl: ORIGIN,
  shareUrl: ORIGIN,
};

const SIGNED_IN = { user: { name: "Ada", email: "ada@example.com", emailVerified: true } };

/** A Better Auth stand-in: the routes only read sessions and claim device codes. */
function gateway(
  overrides: Partial<AuthGateway["api"]> = {},
  handler?: AuthGateway["handler"],
): AuthGateway {
  return {
    handler: handler ?? (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })),
    api: {
      getSession: async () => null,
      deviceVerify: async () => ({ status: "pending", deviceKind: "phone" }),
      ...overrides,
    },
  };
}

function router(overrides: Partial<RouterOptions> = {}) {
  return createRouter({
    auth: gateway(),
    readiness: async () => READY,
    descriptor: DESCRIPTOR,
    emailTransport: "smtp",
    allowedOrigins: [ORIGIN, SHARE],
    ...overrides,
  });
}

function get(path: string, init: RequestInit = {}): Request {
  return new Request(`${ORIGIN}${path}`, init);
}

/** A Better Auth APIError carries its payload on `body`. */
class ApiError extends Error {
  constructor(
    readonly body: { error: string; error_description: string } | { code: string; message: string },
  ) {
    super("error" in body ? body.error_description : body.message);
  }
}

describe("health and readiness", () => {
  it("answers liveness without touching Postgres", async () => {
    const response = await router()(get("/health"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, service: "workspace-api" });
  });

  it("answers 503 with the missing tables when the schema is incomplete", async () => {
    const response = await router({
      readiness: async () => ({
        ok: false,
        database: "ok",
        schema: "incomplete",
        missingTables: ["deviceCode"],
      }),
    })(get("/ready"));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ missingTables: ["deviceCode"] });
  });
});

describe("server descriptor", () => {
  it("refuses to publish a half-configured descriptor", async () => {
    const response = await router({
      descriptor: { authUrl: ORIGIN, relayUrl: null, shareUrl: null },
    })(get("/.well-known/dohc-server"));
    expect(response.status).toBe(503);
    const body = (await response.json()) as { code: string; message: string };
    expect(body.code).toBe("SERVER_DESCRIPTOR_INCOMPLETE");
    expect(body.message).toContain("DOHC_SERVER_RELAY_URL");
    expect(body.message).toContain("DOHC_WEB_ORIGIN");
  });
});

describe("server descriptor keys", () => {
  it("publishes exactly the version 1 keys", async () => {
    const response = await router()(get("/.well-known/dohc-server"));
    expect(await response.json()).toEqual({
      version: 1,
      authUrl: ORIGIN,
      relayUrl: ORIGIN,
      shareUrl: ORIGIN,
    });
  });
});

describe("one-step sign-in", () => {
  const github = { github: { clientId: "id", clientSecret: "secret" } };

  it("keeps the password form open when nothing else is configured", async () => {
    const body = await (await router()(get("/account/sign-in"))).text();
    expect(body).not.toContain("data-provider");
    expect(body).not.toContain("magic-form");
    expect(body).not.toContain("Use a password instead");
    expect(body).toContain('<form id="form" method="post">');
  });

  it("offers only the configured providers and the emailed link above the password form", async () => {
    const body = await (
      await router({ signIn: { providers: github, magicLink: true } })(get("/account/sign-in"))
    ).text();
    expect(body).toContain('data-provider="github"');
    expect(body).toContain("Continue with GitHub");
    expect(body).not.toContain('data-provider="google"');
    expect(body).toContain("Email me a sign-in link");
    expect(body.indexOf("magic-form")).toBeLessThan(body.indexOf("Use a password instead"));
  });

  it("labels the emailed link's address apart from the password form's", async () => {
    const body = await (
      await router({ signIn: { providers: {}, magicLink: true } })(get("/account/sign-in"))
    ).text();
    expect(body).toContain('<label for="magic-email">Email for sign-in link</label>');
    expect(body).toContain('<label for="email">Email</label>');
  });

  it("keeps the invite link's sign-up form open, and offers only it on a closed server", async () => {
    const signIn = { providers: github, magicLink: true };
    const open = await (await router({ signIn })(get("/account/sign-up?next=%2Fjoin"))).text();
    expect(open).toContain("Continue with GitHub");
    expect(open).not.toContain("Use a password instead");
    expect(open).toContain('<form id="form" method="post">');
    const closed = await (
      await router({ signIn, closedSignUp: true })(get("/account/sign-up?next=%2Fjoin"))
    ).text();
    expect(closed).not.toContain("data-provider");
    expect(closed).not.toContain("magic-form");
    expect(closed).toContain('<form id="form" method="post">');
    const elsewhere = await (await router({ signIn })(get("/account/sign-up"))).text();
    expect(elsewhere).toContain("Use a password instead");
  });

  it("shows fixed words for a failed sign-in and never the query", async () => {
    const body = await (
      await router()(get(`/account/sign-in?error=${encodeURIComponent("<b>injected</b>")}`))
    ).text();
    expect(body).toContain("dohc could not sign you in that way.");
    expect(body).not.toContain("injected");
  });

  it("asks for a click before spending an emailed link, and links nowhere that spends it", async () => {
    const pageResponse = await router()(
      get("/account/magic-link?token=tok-1&next=%2Fdevice%3Fuser_code%3DABCD-EFGH"),
    );
    expect(pageResponse.headers.get("referrer-policy")).toBe("same-origin");
    const body = await pageResponse.text();
    expect(body).not.toContain("/api/auth/magic-link/verify");
    expect(body).not.toMatch(/href="[^"]*tok-1/);
    expect(body).toContain('<form method="post" action="/account/magic-link">');
    expect(body).toContain('<input type="hidden" name="token" value="tok-1">');
    expect(body).toContain('<input type="hidden" name="next" value="/device?user_code=ABCD-EFGH">');
    expect(body).toContain("Continue to sign in");
    const hostile = await (
      await router()(get("/account/magic-link?token=tok-1&next=https%3A%2F%2Fevil.example"))
    ).text();
    expect(hostile).not.toContain("evil.example");
    expect(await (await router()(get("/account/magic-link"))).text()).toContain("incomplete");
  });

  it("refuses direct external requests to /api/auth/magic-link/verify", async () => {
    const handler = vi.fn(async () => new Response(null, { status: 302 }));
    const route = router({ auth: gateway({}, handler) });
    const direct = await route(get("/api/auth/magic-link/verify?token=tok-1"));
    expect(direct.status).toBe(404);
    expect(handler).not.toHaveBeenCalled();
  });

  const confirm = (fields: Record<string, string>, headers: Record<string, string> = {}) =>
    new Request(`${ORIGIN}/account/magic-link`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
        cookie: "existing=1",
        ...headers,
      },
      body: new URLSearchParams(fields).toString(),
    });

  it("spends the emailed link from the page's own form and passes on Better Auth's sign-in", async () => {
    const seen: Request[] = [];
    const handler = async (request: Request) => {
      seen.push(request);
      return new Response(null, {
        status: 302,
        headers: { location: "/device?user_code=ABCD-EFGH", "set-cookie": "session=s; HttpOnly" },
      });
    };
    const response = await router({ auth: gateway({}, handler) })(
      confirm({ token: "tok-1", next: "/device?user_code=ABCD-EFGH" }),
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/device?user_code=ABCD-EFGH");
    expect(response.headers.get("set-cookie")).toContain("session=s");
    expect(seen).toHaveLength(1);
    const verify = new URL(seen[0]!.url);
    expect(seen[0]!.method).toBe("GET");
    expect(verify.pathname).toBe("/api/auth/magic-link/verify");
    expect(Object.fromEntries(verify.searchParams)).toEqual({
      token: "tok-1",
      callbackURL: "/device?user_code=ABCD-EFGH",
      errorCallbackURL: "/account/sign-in?error=1",
    });
    expect(seen[0]!.headers.get("cookie")).toBe("existing=1");
  });

  it("preserves next when Better Auth redirects an invalid emailed link to sign-in, including behind HTTPS termination", async () => {
    const handler = async () =>
      new Response(null, {
        status: 302,
        headers: { location: `${ORIGIN}/account/sign-in?error=INVALID_TOKEN` },
      });
    const route = router({ auth: gateway({}, handler) });
    const failed = await route(confirm({ token: "spent", next: "/device?user_code=ABCD-EFGH" }));
    expect(failed.status).toBe(302);
    expect(failed.headers.get("location")).toBe(
      "/account/sign-in?error=1&next=%2Fdevice%3Fuser_code%3DABCD-EFGH",
    );
    const proxied = await route(
      new Request("http://workspace-api:3001/account/magic-link", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: ORIGIN,
          "sec-fetch-site": "same-origin",
        },
        body: new URLSearchParams({
          token: "spent",
          next: "/device?user_code=ABCD-EFGH",
        }).toString(),
      }),
    );
    expect(proxied.status).toBe(302);
    expect(proxied.headers.get("location")).toBe(
      "/account/sign-in?error=1&next=%2Fdevice%3Fuser_code%3DABCD-EFGH",
    );
  });

  it("refuses an emailed link posted from another site", async () => {
    const handler = vi.fn(async () => new Response(null, { status: 302 }));
    const route = router({ auth: gateway({}, handler) });
    const attempts: Record<string, string>[] = [
      { origin: "https://evil.example" },
      { "sec-fetch-site": "cross-site" },
      { origin: "" },
    ];
    for (const headers of attempts)
      expect((await route(confirm({ token: "tok-1" }, headers))).status).toBe(403);
    expect(handler).not.toHaveBeenCalled();
  });

  it("returns a refused emailed link to the sign-in page, keeping only a safe next page", async () => {
    const handler = async () => Response.json({ code: "SIGN_UP_CLOSED" }, { status: 403 });
    const route = router({ auth: gateway({}, handler) });
    const refused = await route(confirm({ token: "tok-1", next: "/device?user_code=ABCD-EFGH" }));
    expect(refused.status).toBe(302);
    expect(refused.headers.get("location")).toBe(
      "/account/sign-in?error=1&next=%2Fdevice%3Fuser_code%3DABCD-EFGH",
    );
    const hostile = await route(confirm({ token: "tok-1", next: "//evil.example" }));
    expect(hostile.headers.get("location")).toBe("/account/sign-in?error=1");
    const empty = await route(confirm({ next: "/join" }));
    expect(empty.headers.get("location")).toBe("/account/sign-in?error=1&next=%2Fjoin");
  });

  it("keeps the next page on the sign-in page after a failure", async () => {
    const body = await (
      await router()(get("/account/sign-in?error=1&next=%2Fdevice%3Fuser_code%3DABCD-EFGH"))
    ).text();
    expect(body).toContain("dohc could not sign you in that way.");
    expect(body).toContain('data-next="/device?user_code=ABCD-EFGH"');
    const billing = await (await router()(get("/account/sign-in?next=%2Fbilling"))).text();
    expect(billing).toContain('data-next="/billing"');
  });
});

describe("email delivery gate", () => {
  const routes = [
    "/api/auth/sign-up/email",
    "/api/auth/request-password-reset",
    "/api/auth/forget-password",
    "/api/auth/send-verification-email",
    "/api/auth/sign-in/magic-link",
  ];

  it("refuses the routes that would send mail when no transport is configured", async () => {
    const handle = router({ emailTransport: "none" });
    for (const path of routes) {
      const response = await handle(get(path, { method: "POST", body: "{}" }));
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ code: "EMAIL_DELIVERY_UNCONFIGURED" });
    }
  });
});

describe("auth body limit", () => {
  function endless() {
    const counted = { pulled: 0 };
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          counted.pulled += 1;
          controller.enqueue(new Uint8Array(16 * 1024));
        },
      },
      { highWaterMark: 0 },
    );
    return { body, counted };
  }

  function post(body: BodyInit, headers: Record<string, string> = {}): Request {
    return new Request(`${ORIGIN}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
      duplex: "half",
    } as RequestInit);
  }

  it("answers 413 to a declared body past the limit without reading it", async () => {
    const handler = vi.fn(async () => Response.json({ ok: true }));
    const { body, counted } = endless();
    const response = await router({ auth: gateway({}, handler) })(
      post(body, { "content-length": String(AUTH_BODY_MAX_BYTES + 1) }),
    );
    expect(response.status).toBe(413);
    expect(response.headers.get("connection")).toBe("close");
    expect(await response.json()).toMatchObject({ code: "BODY_TOO_LARGE" });
    expect(counted.pulled).toBe(0);
    expect(handler).not.toHaveBeenCalled();
  });

  it("answers 413 once a body with no declared length passes the limit", async () => {
    const handler = vi.fn(async () => Response.json({ ok: true }));
    const { body, counted } = endless();
    const response = await router({ auth: gateway({}, handler) })(post(body));
    expect(response.status).toBe(413);
    expect(response.headers.get("connection")).toBe("close");
    expect(counted.pulled).toBe(AUTH_BODY_MAX_BYTES / (16 * 1024) + 1);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("cross-origin access", () => {
  it("answers a configured origin with credentialed CORS headers", async () => {
    const response = await router()(get("/api/auth/get-session", { headers: { origin: SHARE } }));
    expect(response.headers.get("access-control-allow-origin")).toBe(SHARE);
    expect(response.headers.get("access-control-allow-credentials")).toBe("true");
    expect(response.headers.get("vary")).toBe("Origin");
  });

  it("gives an unconfigured origin no access", async () => {
    const response = await router()(
      get("/api/auth/get-session", { headers: { origin: "https://evil.example" } }),
    );
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("account pages", () => {
  it("serves sign-in with a strict policy and no third-party asset", async () => {
    const response = await router()(get("/account/sign-in"));
    const body = await response.text();
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(body).toContain(ACCOUNT_CSS_PATH);
    expect(body).toContain(ACCOUNT_JS_PATH);
    expect(body).toContain('class="brand-mark"');
    expect(body).not.toContain("<script>");
    expect(body).not.toContain("<style");
    expect(body.replace('<a href="https://dohc.computer/#downloads">', "")).not.toMatch(
      /https?:\/\/(?!localhost)/,
    );
  });

  it("keeps a hostile next destination off the page", async () => {
    for (const next of ["https://evil.example", "//evil.example/path", "/\\evil.example/path"]) {
      const body = await (
        await router()(get(`/account/sign-in?next=${encodeURIComponent(next)}`))
      ).text();
      expect(body).not.toContain("evil.example");
      expect(body).not.toContain("data-next");
    }
  });

  it("serves the reset page only as a token-carrying page", async () => {
    const withToken = await (await router()(get("/account/reset-password?token=abc"))).text();
    expect(withToken).toContain('data-token="abc"');
    const without = await (await router()(get("/account/reset-password"))).text();
    expect(without).toContain("This reset link is incomplete");
  });
});

describe("a form submitted before the page script loads", () => {
  const signIn = { providers: {}, magicLink: true };
  const pages = [
    "/account/sign-in?next=%2Fdevice%3Fuser_code%3DABCD-EFGH",
    "/account/sign-up?next=%2Fjoin",
    "/account/verify-email?next=%2Fjoin",
    "/account/forgot-password",
    "/account/reset-password?token=reset-token&next=%2Fjoin",
  ];

  it.each(pages)("posts from %s, never putting its fields in the address", async (path) => {
    for (const closedSignUp of [false, true]) {
      const body = await (await router({ signIn, closedSignUp })(get(path))).text();
      const forms = body.match(/<form[^>]*>/g) ?? [];
      expect(forms.length).toBeGreaterThan(0);
      for (const form of forms) expect(form).toContain('method="post"');
    }
  });

  it.each(pages)("returns to %s without using what was typed", async (path) => {
    const handler = vi.fn<AuthGateway["handler"]>();
    const response = await router({ auth: gateway({}, handler) })(
      get(path, {
        method: "POST",
        body: new URLSearchParams({ email: "ada@example.com", password: "typed-early" }),
      }),
    );
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(path);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(handler).not.toHaveBeenCalled();
  });

  it("leaves no body behind to stall the next request on the connection", async () => {
    const post = (length: number) =>
      get("/account/sign-in", { method: "POST", body: "a".repeat(length) });
    const typed = post(200);
    const response = await router()(typed);
    expect(typed.bodyUsed).toBe(true);
    expect(response.headers.get("connection")).toBeNull();
    const oversized = await router()(post(AUTH_BODY_MAX_BYTES + 1));
    expect(oversized.status).toBe(303);
    expect(oversized.headers.get("connection")).toBe("close");
  });
});

describe("device verification page", () => {
  it("requires a signed-in account before claiming a code", async () => {
    const response = await router()(get("/device?user_code=ABCD-EFGH"));
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "/account/sign-in?next=%2Fdevice%3Fuser_code%3DABCD-EFGH",
    );
  });

  it("refuses a phone's session with a way to sign in on a computer, and offers no decision", async () => {
    const response = await router({
      auth: gateway({
        getSession: async () => SIGNED_IN,
        deviceVerify: async () => {
          throw new ApiError({
            code: "PHONE_SESSION_REFUSED",
            message: "A phone sign-in can't do this. Use dohc on a computer.",
          });
        },
      }),
    })(get("/device?user_code=ABCD-EFGH"));
    const body = await response.text();
    expect(response.status).toBe(403);
    expect(body).toContain("Approve this on a computer");
    expect(body).toContain('id="sign-out-sign-in"');
    expect(body).toContain('data-next="/account/sign-in?next=');
    expect(body).not.toContain('id="approve"');
  });

  it("does not offer a second decision on a handled code", async () => {
    const body = await (
      await router({
        auth: gateway({
          getSession: async () => SIGNED_IN,
          deviceVerify: async () => ({ status: "approved", deviceKind: "desktop" }),
        }),
      })(get("/device?user_code=ABCD-EFGH"))
    ).text();
    expect(body).toContain("already used");
    expect(body).not.toContain('id="approve"');
  });
});

describe("test seams", () => {
  it("has no device approval seam and no captured mail by default", async () => {
    const handle = router();
    expect((await handle(get("/test/device/approve", { method: "POST", body: "{}" }))).status).toBe(
      404,
    );
    expect((await handle(get("/test/email/messages"))).status).toBe(404);
  });
});

describe("unexpected failures", () => {
  it("answers with a generic error and keeps the link out of the log", async () => {
    const logged: unknown[][] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      logged.push(args);
    });
    const response = await router({
      auth: gateway({
        getSession: async () => {
          throw new Error("the database went away");
        },
      }),
    })(get("/account?token=a-live-credential"));
    spy.mockRestore();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ ok: false, error: "internal error" });
    expect(JSON.stringify(logged)).not.toContain("a-live-credential");
    expect(JSON.stringify(logged)).toContain("request failed");
  });
});

describe("crash reports", () => {
  const REPORT = "dohc crash report\n\nProcess: main\nError: TypeError: a secret-looking message";
  function send(headers: Record<string, string> = {}): Request {
    return new Request(`${ORIGIN}/api/crash-reports`, {
      method: "POST",
      headers: { "content-type": "text/plain; charset=utf-8", ...headers },
      body: REPORT,
    });
  }

  it("is not a route unless the operator turned crash reports on", async () => {
    const response = await router()(send());
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ ok: false, error: "route not found" });
  });

  it("never logs a report, even when storing it fails", async () => {
    const logged: unknown[] = [];
    const spies = (["log", "info", "warn", "error"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logged.push(args)),
    );
    const crashReports = createCrashReportIntake({
      store: {
        insert: async () => {
          throw new Error(`insert failed for ${REPORT}`);
        },
        deleteExpired: async () => 0,
      },
    });
    const response = await router({ crashReports })(send());
    for (const spy of spies) spy.mockRestore();
    expect(response.status).toBe(500);
    expect(JSON.stringify(logged)).not.toContain("secret-looking");
  });
});
