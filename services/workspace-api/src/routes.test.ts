import { parseConnectServerUrl } from "@dohc/workspace-contracts/deep-links";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import { ACCOUNT_CSS_PATH, ACCOUNT_FONT_PATH, ACCOUNT_JS_PATH } from "./assets";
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

  it("answers 200 when the database carries the auth schema", async () => {
    const response = await router()(get("/ready"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true });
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
  it("serves hashed account assets under the account route", async () => {
    expect((await router()(get(ACCOUNT_CSS_PATH))).status).toBe(200);
    expect((await router()(get(ACCOUNT_JS_PATH))).status).toBe(200);
  });

  it("publishes the three public origins", async () => {
    const response = await router()(get("/.well-known/dohc-server"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      version: 1,
      authUrl: ORIGIN,
      relayUrl: ORIGIN,
      shareUrl: ORIGIN,
    });
  });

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

describe("email delivery gate", () => {
  const routes = [
    "/api/auth/sign-up/email",
    "/api/auth/request-password-reset",
    "/api/auth/forget-password",
    "/api/auth/send-verification-email",
  ];

  it("refuses the routes that would send mail when no transport is configured", async () => {
    const handle = router({ emailTransport: "none" });
    for (const path of routes) {
      const response = await handle(get(path, { method: "POST", body: "{}" }));
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ code: "EMAIL_DELIVERY_UNCONFIGURED" });
    }
  });

  it("leaves the rest of the auth surface working without a transport", async () => {
    const response = await router({ emailTransport: "none" })(
      get("/api/auth/sign-in/email", { method: "POST", body: "{}" }),
    );
    expect(response.status).toBe(200);
  });

  it("passes the same routes through once a transport exists", async () => {
    const response = await router()(get(routes[0] as string, { method: "POST", body: "{}" }));
    expect(response.status).toBe(200);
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

  it("passes a body within the limit to Better Auth unchanged", async () => {
    const received: string[] = [];
    const handle = router({
      auth: gateway(
        {},
        async (request) => (received.push(await request.text()), Response.json({ ok: true })),
      ),
    });
    const body = JSON.stringify({
      email: "ada@example.com",
      password: "x".repeat(AUTH_BODY_MAX_BYTES - 64),
    });
    const response = await handle(post(body));
    expect(response.status).toBe(200);
    expect(received).toEqual([body]);
  });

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

  it("answers a preflight from a configured origin", async () => {
    const response = await router()(
      get("/api/auth/sign-in/email", { method: "OPTIONS", headers: { origin: ORIGIN } }),
    );
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe(ORIGIN);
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
    // The one outside address is a plain link to download dohc.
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

  it("carries a same-origin next destination through sign-in", async () => {
    const body = await (
      await router()(get("/account/sign-in?next=%2Fdevice%3Fuser_code%3DABCD-EFGH"))
    ).text();
    expect(body).toContain('data-next="/device?user_code=ABCD-EFGH"');
  });

  it("asks for a name and password at sign-up only on an open server", async () => {
    const open = await (await router()(get("/account/sign-up"))).text();
    expect(open).toContain('id="name"');
    expect(open).toContain('id="password"');
    expect(open).toContain("Send a verification link");

    const closed = await (await router({ closedSignUp: true })(get("/account/sign-up"))).text();
    expect(closed).not.toContain('id="name"');
    expect(closed).not.toContain('id="password"');
    expect(closed).not.toContain("Send a verification link");
  });

  it("sends a closed server's new accounts to their email to choose a password", async () => {
    const closed = await (
      await router({ closedSignUp: true })(
        get("/account/verify-email?next=%2Fdevice%3Fuser_code%3DABCD-EFGH"),
      )
    ).text();
    expect(closed).toContain("<h1>Choose your password</h1>");
    expect(closed).toContain('data-sign-up="closed"');
    const open = await (await router()(get("/account/verify-email"))).text();
    expect(open).toContain("<h1>Verify your email</h1>");
    expect(open).not.toContain("data-sign-up");
  });

  it("tells a new account its link is on the way without asking to send another", async () => {
    for (const closedSignUp of [true, false]) {
      const body = await (
        await router({ closedSignUp })(get("/account/verify-email?next=%2Fjoin&sent=1"))
      ).text();
      expect(body).toContain("<h1>Check your email</h1>");
      expect(body).toContain(
        closedSignUp
          ? "dohc sent you a link to choose your password."
          : "dohc sent you a link to verify your email.",
      );
      expect(body).toContain("Then open your invite link again to join the workspace.");
      expect(body).toContain('<form id="form" hidden>');
      expect(body).toContain('<a href="/account/verify-email?next=%2Fjoin">Send a new link</a>');
    }
  });

  it("tells a person signing up from an invite link to open it again after confirming", async () => {
    for (const closedSignUp of [true, false]) {
      const body = await (
        await router({ closedSignUp })(get("/account/verify-email?next=%2Fjoin"))
      ).text();
      expect(body).toContain("Then open your invite link again to join the workspace.");
    }
    const plain = await (
      await router({ closedSignUp: true })(get("/account/verify-email?next=%2Faccount"))
    ).text();
    expect(plain).not.toContain("invite link");
    // Sign-up keeps the join page, so the page sends the invite link's token from this tab.
    expect(
      await (await router({ closedSignUp: true })(get("/account/sign-up?next=%2Fjoin"))).text(),
    ).toContain('data-next="/join"');
    for (const refused of ["%2F%2Fjoin", "%2Fjoin%3Fx", "%2Fjoinx"]) {
      expect(
        await (await router()(get(`/account/sign-up?next=${refused}`))).text(),
        refused,
      ).not.toContain("data-next");
    }
  });

  it("brings a person who signs up from an invitation email back to their workspaces", async () => {
    for (const closedSignUp of [true, false]) {
      expect(
        await (await router({ closedSignUp })(get("/account/sign-up?next=%2Fworkspaces"))).text(),
      ).toContain('data-next="/workspaces"');
    }
    expect(
      await (await router()(get("/account/verify-email?next=%2Fworkspaces"))).text(),
    ).toContain('<a href="/workspaces">Open your workspaces</a>');
    for (const refused of ["%2Fworkspaces%2F", "%2Fworkspacesx", "%2F%2Fworkspaces"]) {
      expect(
        await (await router()(get(`/account/sign-up?next=${refused}`))).text(),
        refused,
      ).not.toContain("data-next");
    }
  });

  it("continues a device sign-in after a new password", async () => {
    const body = await (
      await router()(
        get("/account/reset-password?token=abc&next=%2Fdevice%3Fuser_code%3DABCD-EFGH"),
      )
    ).text();
    expect(body).toContain('href="/account/sign-in?next=%2Fdevice%3Fuser_code%3DABCD-EFGH"');
    const hostile = await (
      await router()(get("/account/reset-password?token=abc&next=https%3A%2F%2Fevil.example"))
    ).text();
    expect(hostile).not.toContain("evil.example");
  });

  it("sends a signed-out visitor from the account page to sign-in", async () => {
    const response = await router()(get("/account"));
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/account/sign-in?next=%2Faccount");
  });

  it("shows the signed-in account and where to get dohc", async () => {
    const response = await router({
      auth: gateway({ getSession: async () => SIGNED_IN }),
    })(get("/account"));
    const body = await response.text();
    expect(body).toContain("ada@example.com");
    expect(body).toContain("Download dohc</a>, then choose Connect server in the app.");
  });

  it("tells someone who opened the server's address what it is and where to get dohc", async () => {
    const named = router({ descriptor: { ...DESCRIPTOR, name: "dohc Drive" } });
    for (const path of [
      "/account/sign-in",
      "/account/sign-in?next=%2Faccount",
      "/account/sign-up",
    ]) {
      const body = await (await named(get(path))).text();
      expect(body).toContain("<p>dohc Drive syncs and shares your dohc workspaces.</p>");
      expect(body).toContain(
        '<a href="https://dohc.computer/#downloads">Download dohc</a>, then choose Connect server in the app.',
      );
    }
    // The app's sign-in and share links already know where they are going.
    for (const next of ["/device?user_code=ABCD-EFGH", "/join", "/workspaces"]) {
      for (const page of ["sign-in", "sign-up"]) {
        const body = await (
          await named(get(`/account/${page}?next=${encodeURIComponent(next)}`))
        ).text();
        expect(body).not.toContain("Download dohc");
      }
    }
    for (const descriptor of [DESCRIPTOR, { ...DESCRIPTOR, name: "dohc" }]) {
      const body = await (await router({ descriptor })(get("/account/sign-in"))).text();
      expect(body).toContain("<p>This server syncs and shares your dohc workspaces.</p>");
    }
  });

  it("serves the reset page only as a token-carrying page", async () => {
    const withToken = await (await router()(get("/account/reset-password?token=abc"))).text();
    expect(withToken).toContain('data-token="abc"');
    const without = await (await router()(get("/account/reset-password"))).text();
    expect(without).toContain("This reset link is incomplete");
  });

  it("asks for a name only on a closed server's setup link", async () => {
    const reset = await (await router()(get("/account/reset-password?token=abc"))).text();
    expect(reset).toContain("<h1>Choose a new password</h1>");
    expect(reset).not.toContain('id="name"');
    const setup = await (await router()(get("/account/reset-password?token=abc&setup=1"))).text();
    expect(setup).toContain("<h1>Finish setting up your account</h1>");
    expect(setup).toContain('id="name"');
  });

  it("serves the hashed assets with a long-lived cache", async () => {
    const css = await router()(get(ACCOUNT_CSS_PATH));
    expect(css.headers.get("content-type")).toContain("text/css");
    expect(css.headers.get("cache-control")).toContain("immutable");
    const js = await router()(get(ACCOUNT_JS_PATH));
    expect(js.headers.get("content-type")).toContain("javascript");
  });

  it("serves the font its stylesheet names, which the pages' policy lets them load", async () => {
    const page = await router()(get("/account/sign-in"));
    expect(page.headers.get("content-security-policy")).toContain("font-src 'self'");
    const css = await (await router()(get(ACCOUNT_CSS_PATH))).text();
    expect(css).toContain(`url("${ACCOUNT_FONT_PATH}")`);
    const font = await router()(get(ACCOUNT_FONT_PATH));
    expect(font.status).toBe(200);
    expect(font.headers.get("content-type")).toBe("font/woff2");
    expect(font.headers.get("cache-control")).toContain("immutable");
    const packaged = readFileSync(
      createRequire(import.meta.url).resolve(
        "@fontsource-variable/inter/files/inter-latin-opsz-normal.woff2",
      ),
    );
    expect(
      Buffer.from(await font.arrayBuffer()).equals(packaged),
      "src/accountFont.ts is not the installed Inter file. Run pnpm --filter @dohc/workspace-api write:account-font.",
    ).toBe(true);
  });
});

describe("device verification page", () => {
  it("shows this server's address and a link that fills it in on the desktop", async () => {
    const body = await (await router()(get("/device"))).text();
    expect(body).toContain(`<span id="server-address">${ORIGIN}</span>`);
    const href = /class="button-link open-dohc" href="([^"]+)"/.exec(body)?.[1];
    expect(parseConnectServerUrl(href!.replaceAll("&amp;", "&"))).toBe(ORIGIN);
    expect(body).toContain('name="user_code"');
  });

  it("requires a signed-in account before claiming a code", async () => {
    const response = await router()(get("/device?user_code=ABCD-EFGH"));
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "/account/sign-in?next=%2Fdevice%3Fuser_code%3DABCD-EFGH",
    );
  });

  it("claims the code for the signed-in account and offers the decision", async () => {
    const claimed: string[] = [];
    const response = await router({
      auth: gateway({
        getSession: async () => SIGNED_IN,
        deviceVerify: async ({ query }) => {
          claimed.push(query.user_code);
          return { status: "pending", deviceKind: "phone" };
        },
      }),
    })(get("/device?user_code=ABCD-EFGH"));
    const body = await response.text();
    expect(claimed).toEqual(["ABCD-EFGH"]);
    expect(body).toContain("ABCD-EFGH");
    expect(body).toContain("Approve");
    expect(body).toContain("Deny");
    expect(body.indexOf('id="deny"')).toBeLessThan(body.indexOf('id="approve"'));
    expect(body).toContain("ada@example.com");
    expect(body).toContain("Connect this phone to dohc?");
    expect(body).toContain(
      "<p>Only approve this if you just started signing in on your phone.</p>",
    );
    expect(body).toContain('data-device-kind="phone"');
  });

  it("names a computer's sign-in as one", async () => {
    const body = await (
      await router({
        auth: gateway({
          getSession: async () => SIGNED_IN,
          deviceVerify: async () => ({ status: "pending", deviceKind: "desktop" }),
        }),
      })(get("/device?user_code=ABCD-EFGH"))
    ).text();
    expect(body).toContain("Connect this computer to dohc?");
    expect(body).toContain("It can read and change your workspaces.");
    expect(body).toContain('data-device-kind="desktop"');
    expect(body).toContain("signing in on your computer.");
  });

  it("offers no decision on a code without a known kind", async () => {
    const response = await router({
      auth: gateway({
        getSession: async () => SIGNED_IN,
        deviceVerify: async () => ({ status: "pending", deviceKind: null }),
      }),
    })(get("/device?user_code=ABCD-EFGH"));
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain('id="approve"');
  });

  it("explains an expired code and offers no decision", async () => {
    const response = await router({
      auth: gateway({
        getSession: async () => SIGNED_IN,
        deviceVerify: async () => {
          throw new ApiError({
            error: "expired_token",
            error_description: "User code has expired",
          });
        },
      }),
    })(get("/device?user_code=ABCD-EFGH"));
    const body = await response.text();
    expect(response.status).toBe(400);
    expect(body).toContain("expired");
    expect(body).not.toContain('id="approve"');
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

  it("explains a code the server does not know", async () => {
    const body = await (
      await router({
        auth: gateway({
          getSession: async () => SIGNED_IN,
          deviceVerify: async () => {
            throw new ApiError({
              error: "invalid_request",
              error_description: "Invalid user code",
            });
          },
        }),
      })(get("/device?user_code=NOPE"))
    ).text();
    expect(body).toContain("does not know that code");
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

  it("exposes captured mail only when the caller supplied a capture seam", async () => {
    const response = await router({
      seams: { sentEmails: () => [{ to: "ada@example.com", subject: "Verify", text: "link" }] },
    })(get("/test/email/messages"));
    expect(await response.json()).toMatchObject({ messages: [{ to: "ada@example.com" }] });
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

describe("unknown routes", () => {
  it("answers an unknown API path with JSON", async () => {
    const response = await router()(get("/api/nope"));
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toContain("application/json");
  });

  it("answers an unknown page with HTML", async () => {
    const response = await router()(get("/nope"));
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toContain("text/html");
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

  it("stores a report when crash reports are on", async () => {
    const stored: string[] = [];
    const crashReports = createCrashReportIntake({
      store: {
        insert: async ({ body }) => (stored.push(body), true),
        deleteExpired: async () => 0,
      },
    });
    const response = await router({ crashReports })(send());
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ ok: true, id: expect.any(String) });
    expect(stored).toEqual([REPORT]);

    const read = await router({ crashReports })(get("/api/crash-reports"));
    expect(read.status).toBe(405);
    expect(read.headers.get("allow")).toBe("POST");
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
