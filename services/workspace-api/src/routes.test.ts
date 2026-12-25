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

describe("one-step sign-in", () => {
  const github = { github: { clientId: "id", clientSecret: "secret" } };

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

  const confirm = (fields: Record<string, string>, headers: Record<string, string> = {}) =>
    new Request(`${ORIGIN}/account/magic-link`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
        ...headers,
      },
      body: new URLSearchParams(fields).toString(),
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

  function post(body: BodyInit): Request {
    return new Request(`${ORIGIN}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      duplex: "half",
    } as RequestInit);
  }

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
});

describe("a form submitted before the page script loads", () => {
  const signIn = { providers: {}, magicLink: true };
  const pages = [
    "/account/sign-in?next=%2Fdevice%3Fuser_code%3DABCD-EFGH",
    "/account/sign-up?next=%2Fjoin",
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
});

describe("device verification page", () => {
  it("requires a signed-in account before claiming a code", async () => {
    const response = await router()(get("/device?user_code=ABCD-EFGH"));
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "/account/sign-in?next=%2Fdevice%3Fuser_code%3DABCD-EFGH",
    );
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
  function send(): Request {
    return new Request(`${ORIGIN}/api/crash-reports`, {
      method: "POST",
      headers: { "content-type": "text/plain; charset=utf-8" },
      body: REPORT,
    });
  }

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
