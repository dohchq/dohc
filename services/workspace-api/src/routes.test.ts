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
    expect(body).toContain('<form id="form">');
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

  it("offers no emailed link when the server cannot send mail", async () => {
    const body = await (
      await router({ emailTransport: "none", signIn: { providers: github, magicLink: true } })(
        get("/account/sign-in"),
      )
    ).text();
    expect(body).toContain('data-provider="github"');
    expect(body).not.toContain("magic-form");
  });

  it("shows fixed words for a failed sign-in and never the query", async () => {
    const body = await (
      await router()(get(`/account/sign-in?error=${encodeURIComponent("<b>injected</b>")}`))
    ).text();
    expect(body).toContain("dohc could not sign you in that way.");
    expect(body).not.toContain("injected");
  });

  it("asks for a click before spending an emailed link", async () => {
    const body = await (
      await router()(get("/account/magic-link?token=tok-1&next=%2Fdevice%3Fuser_code%3DABCD-EFGH"))
    ).text();
    expect(body).toContain(
      "/api/auth/magic-link/verify?token=tok-1&amp;callbackURL=%2Fdevice%3Fuser_code%3DABCD-EFGH",
    );
    expect(body).toContain("Sign in to dohc");
    const hostile = await (
      await router()(get("/account/magic-link?token=tok-1&next=https%3A%2F%2Fevil.example"))
    ).text();
    expect(hostile).not.toContain("evil.example");
    expect(await (await router()(get("/account/magic-link"))).text()).toContain("incomplete");
  });

  it("returns a refused emailed link to the sign-in page", async () => {
    const handler = async () => Response.json({ code: "SIGN_UP_CLOSED" }, { status: 403 });
    const response = await router({ auth: gateway({}, handler) })(
      get("/api/auth/magic-link/verify?token=tok-1"),
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/account/sign-in?error=1");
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
