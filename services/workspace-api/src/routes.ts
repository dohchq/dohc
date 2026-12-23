import type { EmailMessage } from "@dohc/workspace-auth/smtp";
import {
  ACCOUNT_CSS,
  ACCOUNT_CSS_PATH,
  ACCOUNT_FONT,
  ACCOUNT_FONT_PATH,
  ACCOUNT_JS,
  ACCOUNT_JS_PATH,
} from "./assets";
import type { EmailTransport, ServerDescriptor, SignInOptions } from "./config";
import { CRASH_REPORT_PATH, type CrashReportIntake } from "./crashReports";
import {
  accountPage,
  devicePage,
  forgotPasswordPage,
  magicLinkPage,
  notFoundPage,
  type QuickSignIn,
  resetPasswordPage,
  signInPage,
  signUpPage,
  verifyEmailPage,
} from "./pages";
import type { ReadinessReport } from "./readiness";
import { readBodyAtMost, type BodyRead } from "./readBody";
import { authPattern, PAGE_PATTERNS, WORKSPACE_API_REQUEST_LOG } from "./requestLog";
import { isAccountNextPath } from "@dohc/workspace-auth/betterAuth";

// Every route this service answers. main.ts owns the process (env, Postgres,
// sockets); this module owns request handling so the routes can be tested
// against a fake auth gateway.

/** The slice of Better Auth the routes use. main.ts adapts the real instance. */
export interface AuthGateway {
  handler(request: Request): Promise<Response>;
  api: {
    getSession(input: {
      headers: Headers;
    }): Promise<{ user: { name: string; email: string; emailVerified: boolean } } | null>;
    /** Claims the code for the signed-in account, and says which kind of sign-in it asks for. */
    deviceVerify(input: {
      query: { user_code: string };
      headers: Headers;
    }): Promise<{ status?: string | null; deviceKind: "phone" | "desktop" | null }>;
  };
}

export interface RouterOptions {
  auth: AuthGateway;
  readiness: () => Promise<ReadinessReport>;
  descriptor: ServerDescriptor;
  emailTransport: EmailTransport;
  /** Origins answered with CORS headers; everything else gets none. */
  allowedOrigins: string[];
  /** True when only approved or invited addresses may create accounts. */
  closedSignUp?: boolean;
  /** Sign-in buttons beside the password form. None when absent. */
  signIn?: SignInOptions;
  /** Present only when the operator turned on crash reports. */
  crashReports?: CrashReportIntake;
  /** Development and test only. main.ts decides whether these exist. */
  seams?: {
    deviceApprove?: (request: Request) => Promise<Response>;
    sentEmails?: () => EmailMessage[];
  };
}

// Every body a dohc client sends to /api/auth is a small JSON object.
export const AUTH_BODY_MAX_BYTES = 64 * 1024;

/** Routes that make Better Auth send mail, and so need a transport. */
const EMAIL_ROUTES = new Set([
  "/api/auth/sign-up/email",
  "/api/auth/request-password-reset",
  "/api/auth/forget-password",
  "/api/auth/send-verification-email",
  "/api/auth/sign-in/magic-link",
]);

const PAGE_ROUTES: ReadonlySet<string> = new Set(PAGE_PATTERNS);

/** Pages whose forms the page script submits. */
const FORM_PAGES: ReadonlySet<string> = new Set([
  "/account/sign-in",
  "/account/sign-up",
  "/account/verify-email",
  "/account/forgot-password",
  "/account/reset-password",
]);

const PAGE_HEADERS: Record<string, string> = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "content-security-policy":
    "default-src 'none'; style-src 'self'; script-src 'self'; font-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
};

export function createRouter(options: RouterOptions): (request: Request) => Promise<Response> {
  const allowed = new Set(options.allowedOrigins);
  const closed = options.closedSignUp === true;
  const quick: QuickSignIn = {
    providers: (["google", "github"] as const).filter(
      (provider) => options.signIn?.providers[provider] !== undefined,
    ),
    magicLink: options.signIn?.magicLink === true,
  };
  const ownOrigin = new URL(options.descriptor.authUrl).origin;

  return async function handle(request: Request): Promise<Response> {
    try {
      return await route(request);
    } catch {
      // Never the URL: a verification or reset link in a log is a live credential.
      console.error(`[workspace-api] ${request.method} request failed.`);
      return json({ ok: false, error: "internal error" }, 500);
    }
  };

  async function route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const cors = corsHeaders(request.headers.get("origin"), allowed);
    const mark = (pattern: Parameters<typeof WORKSPACE_API_REQUEST_LOG.mark>[1]) =>
      WORKSPACE_API_REQUEST_LOG.mark(request, pattern);

    if (path.startsWith("/api/auth/")) mark(authPattern(path));
    if (request.method === "OPTIONS" && path.startsWith("/api/auth/")) {
      return new Response(null, { status: 204, headers: cors });
    }

    if (path.startsWith("/api/auth/")) {
      // Emailed sign-in links must be confirmed by POST /account/magic-link so
      // a mail scanner or cross-site GET cannot spend a token or mint a session.
      if (path === "/api/auth/magic-link/verify") {
        return json({ ok: false, error: "route not found" }, 404, cors);
      }
      const requestOrigin = request.headers.get("origin");
      if (requestOrigin !== null && !allowed.has(requestOrigin)) {
        return json({ code: "INVALID_ORIGIN", message: "This origin is not allowed." }, 403, cors);
      }
      if (
        options.emailTransport === "none" &&
        EMAIL_ROUTES.has(path) &&
        request.method === "POST"
      ) {
        return json(
          {
            code: "EMAIL_DELIVERY_UNCONFIGURED",
            message: "This server cannot send email yet. Contact the server owner.",
          },
          503,
          cors,
        );
      }
      const bounded = await withBodyAtMost(request, AUTH_BODY_MAX_BYTES);
      if (!bounded) {
        return json({ code: "BODY_TOO_LARGE", message: "This request is too large." }, 413, {
          ...cors,
          connection: "close",
        });
      }
      const response = await options.auth.handler(bounded);
      response.headers.set("cache-control", "no-store");
      for (const [name, value] of Object.entries(cors)) response.headers.set(name, value);
      return response;
    }

    if (path === "/account/magic-link" && request.method === "POST") {
      mark("/account/magic-link");
      return spendMagicLink(request, url);
    }

    // The browser posts a form here only when the page script hasn't loaded.
    // Nothing uses what was typed. The person gets the same page again, with its
    // reset token or next page, and a reload doesn't send the form twice.
    if (request.method === "POST" && FORM_PAGES.has(path)) {
      mark(path as (typeof PAGE_PATTERNS)[number]);
      // An unread body stalls the next request on this connection.
      const read = await withBodyAtMost(request, AUTH_BODY_MAX_BYTES);
      return redirect(path + url.search, 303, read ? {} : { connection: "close" });
    }

    if (path === CRASH_REPORT_PATH && options.crashReports) {
      mark(CRASH_REPORT_PATH);
      if (request.method !== "POST")
        return json({ ok: false, error: "method not allowed" }, 405, { allow: "POST" });
      const answer = await options.crashReports(request);
      return json(answer.body, answer.status, answer.headers);
    }

    if (request.method === "GET" || request.method === "HEAD") {
      if (path === ACCOUNT_CSS_PATH || path === ACCOUNT_JS_PATH || path === ACCOUNT_FONT_PATH)
        mark("/account/assets/:asset");
      else if (PAGE_ROUTES.has(path)) mark(path as (typeof PAGE_PATTERNS)[number]);
      switch (path) {
        case "/health":
          return json({ ok: true, service: "workspace-api" });
        case "/ready":
          return readyResponse(await options.readiness());
        case "/.well-known/dohc-server":
          return descriptorResponse(options.descriptor, cors);
        case ACCOUNT_CSS_PATH:
          return asset(ACCOUNT_CSS, "text/css; charset=utf-8");
        case ACCOUNT_JS_PATH:
          return asset(ACCOUNT_JS, "text/javascript; charset=utf-8");
        case ACCOUNT_FONT_PATH:
          return asset(ACCOUNT_FONT, "font/woff2");
        case "/":
          return redirect("/account");
        case "/account/sign-in":
          return page(
            signInPage({
              next: isAccountNextPath(url.searchParams.get("next")) ?? undefined,
              serverName: options.descriptor.name,
              failed: url.searchParams.has("error"),
              quick,
            }),
          );
        case "/account/sign-up":
          return page(
            signUpPage({
              next: isAccountNextPath(url.searchParams.get("next")) ?? undefined,
              closed,
              serverName: options.descriptor.name,
              quick,
            }),
          );
        case "/account/magic-link":
          return page(
            magicLinkPage({
              token: url.searchParams.get("token") ?? undefined,
              next: isAccountNextPath(url.searchParams.get("next")) ?? undefined,
            }),
            200,
            // The confirmation form posts to this origin and checks Origin;
            // `no-referrer` can cause browsers to send `Origin: null`.
            { "referrer-policy": "same-origin" },
          );
        case "/account/forgot-password":
          return page(forgotPasswordPage());
        case "/account/reset-password":
          return page(
            resetPasswordPage({
              token: url.searchParams.get("token") ?? undefined,
              next: isAccountNextPath(url.searchParams.get("next")) ?? undefined,
              setup: url.searchParams.get("setup") === "1",
            }),
          );
        case "/account/verify-email": {
          const session = await options.auth.api.getSession({ headers: request.headers });
          return page(
            verifyEmailPage({
              token: url.searchParams.get("token") ?? undefined,
              email: session?.user.email,
              next: isAccountNextPath(url.searchParams.get("next")) ?? undefined,
              closed,
              sent: url.searchParams.get("sent") === "1",
            }),
          );
        }
        case "/device":
          return devicePageFor(options.auth, request, url, options.descriptor.authUrl);
        case "/account": {
          const session = await options.auth.api.getSession({ headers: request.headers });
          if (!session) return redirect("/account/sign-in?next=%2Faccount");
          return page(accountPage(session.user, closed, options.descriptor.name));
        }
      }
      if (options.seams?.sentEmails && path === "/test/email/messages") {
        mark("/test/email/messages");
        return json({ messages: options.seams.sentEmails() });
      }
    }

    if (
      request.method === "POST" &&
      path === "/test/device/approve" &&
      options.seams?.deviceApprove
    ) {
      mark("/test/device/approve");
      return options.seams.deviceApprove(request);
    }

    if (path.startsWith("/test/") || path.startsWith("/api/")) {
      return json({ ok: false, error: "route not found" }, 404);
    }
    return page(notFoundPage(), 404);
  }

  // The emailed link's page posts its token here from the same origin. A mail
  // scanner follows links but doesn't submit forms, and another site can't
  // sign a browser in to someone else's account.
  async function spendMagicLink(request: Request, url: URL): Promise<Response> {
    const site = request.headers.get("sec-fetch-site");
    if (request.headers.get("origin") !== ownOrigin || (site !== null && site !== "same-origin"))
      return page(notFoundPage(), 403);
    const read = await withBodyAtMost(request, AUTH_BODY_MAX_BYTES);
    const form = read ? new URLSearchParams(await read.text()) : new URLSearchParams();
    const next = isAccountNextPath(form.get("next"));
    const failed = signInFailedPath(next);
    const token = form.get("token");
    if (!token) return redirect(failed);
    const headers = new Headers(request.headers);
    for (const name of ["content-type", "content-length", "origin"]) headers.delete(name);
    const verify = new URL("/api/auth/magic-link/verify", ownOrigin);
    verify.search = new URLSearchParams({
      token,
      callbackURL: next ?? "/account",
      // Better Auth decodes `errorCallbackURL` once more before origin-checking
      // it, which rejects a nested `?next=/device?user_code=...`. Pass the
      // plain failure path and re-attach `next` on the error redirect below.
      errorCallbackURL: "/account/sign-in?error=1",
    }).toString();
    const response = await options.auth.handler(new Request(verify, { headers }));
    // A refusal from a hook answers with JSON; the browser gets the sign-in
    // page's fixed words instead.
    if (response.status >= 400) {
      await response.body?.cancel();
      return redirect(failed);
    }
    const location = response.headers.get("location");
    if (location) {
      try {
        const target = new URL(location, ownOrigin);
        if (
          (target.origin === ownOrigin || target.origin === url.origin) &&
          target.pathname === "/account/sign-in"
        ) {
          await response.body?.cancel();
          return redirect(failed);
        }
      } catch {
        // Leave malformed locations untouched.
      }
    }
    response.headers.set("cache-control", "no-store");
    return response;
  }
}

/** The sign-in page's fixed failure words, keeping the page it continues to. */
export function signInFailedPath(next: string | null): string {
  return `/account/sign-in?error=1${next ? `&next=${encodeURIComponent(next)}` : ""}`;
}

// The device page claims the code server-side: a person must be signed in, and
// GET /api/auth/device binds the code to their session before the browser may
// approve it. The page never sees a device code or a token, only the short
// user code the person is already reading off their device.
async function devicePageFor(
  auth: AuthGateway,
  request: Request,
  url: URL,
  serverUrl: string,
): Promise<Response> {
  const userCode = (url.searchParams.get("user_code") ?? "").trim();
  if (!userCode) return page(devicePage({ kind: "prompt", serverUrl }));

  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    return redirect(
      `/account/sign-in?next=${encodeURIComponent(`/device?user_code=${encodeURIComponent(userCode)}`)}`,
    );
  }

  let verified: Awaited<ReturnType<AuthGateway["api"]["deviceVerify"]>>;
  try {
    verified = await auth.api.deviceVerify({
      query: { user_code: userCode },
      headers: request.headers,
    });
  } catch (error) {
    // A phone's session may read itself but never approve a device.
    if (isPhoneSessionRefusal(error)) return page(devicePage({ kind: "phone", userCode }), 403);
    const kind = deviceErrorKind(error);
    if (!kind) throw error;
    return page(devicePage({ kind }), 400);
  }
  const { status, deviceKind } = verified;
  if (status !== "pending") {
    return page(devicePage({ kind: "handled", status: status ?? "unknown" }));
  }
  // The kind comes from the stored code, which the token exchange also checks.
  // A code without one can't be approved.
  if (!deviceKind) return page(devicePage({ kind: "invalid" }), 400);
  return page(devicePage({ kind: "review", userCode, email: session.user.email, deviceKind }));
}

function isPhoneSessionRefusal(error: unknown): boolean {
  return (error as { body?: { code?: unknown } } | null)?.body?.code === "PHONE_SESSION_REFUSED";
}

function deviceErrorKind(error: unknown): "expired" | "invalid" | null {
  const body = (error as { body?: { error?: unknown } } | null)?.body;
  const code = body && typeof body.error === "string" ? body.error : null;
  if (code === "expired_token") return "expired";
  if (code === "invalid_request") return "invalid";
  return null;
}

// The request with its body read into memory, or null once the body is
// declared or read past maxBytes. It never cancels the body, because the
// adapter would then destroy the socket before the 413 reached the client.
async function withBodyAtMost(request: Request, maxBytes: number): Promise<Request | null> {
  if (!request.body) return request;
  if (Number(request.headers.get("content-length") ?? "0") > maxBytes) return null;
  const reader = request.body.getReader();
  let read: BodyRead;
  try {
    read = await readBodyAtMost(reader, maxBytes);
  } finally {
    reader.releaseLock();
  }
  // oxlint-disable-next-line unicorn/no-invalid-fetch-options -- the method is inherited from request, which has a body
  return "bytes" in read ? new Request(request, { body: read.bytes }) : null;
}

function readyResponse(report: ReadinessReport): Response {
  return json(report, report.ok ? 200 : 503);
}

// The descriptor tells a desktop where this self-host's three origins are. It
// answers with all three or none: a half-filled descriptor would send clients
// at origins the operator never configured.
function descriptorResponse(descriptor: ServerDescriptor, cors: Record<string, string>): Response {
  const missing = [
    descriptor.relayUrl ? null : "DOHC_SERVER_RELAY_URL",
    descriptor.shareUrl ? null : "DOHC_WEB_ORIGIN",
  ].filter((name): name is string => name !== null);
  if (missing.length > 0) {
    return json(
      {
        code: "SERVER_DESCRIPTOR_INCOMPLETE",
        message: `This dohc server has no ${missing.join(" and ")}. Set ${missing.length > 1 ? "them" : "it"} to an absolute http(s) origin and restart.`,
      },
      503,
      cors,
    );
  }
  return json(
    {
      version: 1,
      authUrl: descriptor.authUrl,
      relayUrl: descriptor.relayUrl,
      shareUrl: descriptor.shareUrl,
      ...(descriptor.name ? { name: descriptor.name } : {}),
      ...(descriptor.networkAccess ? { networkAccess: descriptor.networkAccess } : {}),
    },
    200,
    cors,
  );
}

function corsHeaders(origin: string | null, allowed: Set<string>): Record<string, string> {
  if (!origin || !allowed.has(origin)) return { vary: "Origin" };
  return {
    vary: "Origin",
    "access-control-allow-origin": origin,
    "access-control-allow-credentials": "true",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type, authorization",
    "access-control-max-age": "600",
  };
}

function page(body: string, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { ...PAGE_HEADERS, ...extra } });
}

function asset(body: string | Uint8Array<ArrayBuffer>, contentType: string): Response {
  return new Response(body, {
    headers: {
      "content-type": contentType,
      "cache-control": "public, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
    },
  });
}

function redirect(
  location: string,
  status: 302 | 303 = 302,
  extra: Record<string, string> = {},
): Response {
  return new Response(null, {
    status,
    headers: { location, "cache-control": "no-store", ...extra },
  });
}

function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extra,
    },
  });
}
