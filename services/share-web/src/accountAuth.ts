import { getCookies, parseSetCookieHeader, splitSetCookieHeader } from "better-auth/cookies";
import { isIP } from "node:net";
import { readBoundedJson } from "@dohc/service-http";
import { selectAccountCookies } from "./namedAccountCookie";
import { fromThisSite } from "./fetchSite";

export interface AccountAuthConfig {
  upstreamUrl: string;
  publicOrigin: string;
}

interface AccountAuthOptions extends AccountAuthConfig {
  fetchAuth?: (request: Request) => Promise<Response>;
  maxRequestBytes: number;
  maxResponseBytes: number;
  timeoutMs: number;
}

/** As much of a browser's user agent as the list of devices shows. */
const MAX_USER_AGENT_CHARS = 256;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function userProjection(
  value: unknown,
  withEmail: boolean,
): { id: string; name: string; email?: string } | null {
  if (
    !record(value) ||
    typeof value.id !== "string" ||
    value.id.length === 0 ||
    typeof value.name !== "string"
  )
    return null;
  if (!withEmail) return { id: value.id, name: value.name };
  return typeof value.email === "string" && value.email.length > 0
    ? { id: value.id, name: value.name, email: value.email }
    : null;
}

// share-web's own session reads that may see the account's email, such as an
// agent's sign-in page. A browser's request is never one, so a page on the
// viewer origin never learns it.
const emailReads = new WeakSet<Request>();

/** Marks share-web's own session read, so its answer names the account's email. */
export function readsAccountEmail(request: Request): Request {
  emailReads.add(request);
  return request;
}

export function createAccountAuthHandler(options: AccountAuthOptions) {
  const origin = new URL(options.publicOrigin);
  const cookies = getCookies({ baseURL: options.publicOrigin });
  const responseCookieNames = new Set(Object.values(cookies).map((cookie) => cookie.name));
  const requestCookieNames = new Set([cookies.sessionToken.name, cookies.dontRememberToken.name]);
  const fetchAuth = options.fetchAuth ?? ((request: Request) => fetch(request));

  function accountCookie(header: string | null): string | null {
    const selected = selectAccountCookies(header, requestCookieNames);
    if (!selected) throw new Error("duplicate account cookie");
    return selected.size ? [...selected.values()].join("; ") : null;
  }

  function checkedCookies(upstream: Response, operation: string): string[] {
    const lines = upstream.headers.getSetCookie();
    let hasSession = false;
    let clearsSession = false;
    const seen = new Set<string>();
    for (const line of lines) {
      const parsed = parseSetCookieHeader(line);
      if (splitSetCookieHeader(line).length !== 1 || parsed.size !== 1)
        throw new Error("invalid auth cookie");
      const [name, attributes] = [...parsed][0]!;
      if (
        !responseCookieNames.has(name) ||
        seen.has(name) ||
        attributes.path !== "/" ||
        "domain" in attributes ||
        !attributes.secure ||
        !attributes.httponly ||
        attributes.samesite !== "lax"
      ) {
        throw new Error("invalid auth cookie");
      }
      seen.add(name);
      if (name === cookies.sessionToken.name) {
        const maxAge = attributes["max-age"];
        hasSession =
          attributes.value.length > 0 &&
          (maxAge === undefined || (Number.isSafeInteger(maxAge) && maxAge > 0));
        clearsSession = attributes.value === "" && attributes["max-age"] === 0;
      }
    }
    if (operation === "sign-in" && !hasSession) throw new Error("missing session cookie");
    if (operation === "sign-out" && !clearsSession) throw new Error("missing session expiry");
    return lines;
  }

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const operation = url.pathname.slice("/api/account/".length);
    const mutation = operation === "sign-in" || operation === "sign-out";
    const refuse = (status: number): Response => Response.json({ ok: false }, { status });
    if (
      url.search ||
      (operation !== "session" && !mutation) ||
      request.method !== (mutation ? "POST" : "GET") ||
      request.headers.get("host") !== origin.host ||
      !fromThisSite(request) ||
      (mutation && request.headers.get("origin") !== options.publicOrigin) ||
      (!mutation &&
        request.headers.has("origin") &&
        request.headers.get("origin") !== options.publicOrigin) ||
      (mutation &&
        request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
          "application/json")
    ) {
      return refuse(404);
    }

    const controller = new AbortController();
    const abort = (): void => controller.abort(request.signal.reason);
    request.signal.addEventListener("abort", abort, { once: true });
    if (request.signal.aborted) abort();
    const deadline = setTimeout(() => controller.abort(), options.timeoutMs);
    let upstreamStarted = false;
    let upstreamResponse: Response | undefined;
    try {
      const headers = new Headers({ accept: "application/json" });
      // main overwrites this header from the socket and configured trusted proxies.
      const clientAddress = request.headers.get("x-dohc-share-web-client-ip");
      if (clientAddress && isIP(clientAddress) !== 0 && !clientAddress.includes("%")) {
        headers.set("x-forwarded-for", clientAddress);
      }
      for (const name of ["origin", "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest"]) {
        const value = request.headers.get(name);
        if (value !== null) headers.set(name, value);
      }
      const cookie = accountCookie(request.headers.get("cookie"));
      if (cookie) headers.set("cookie", cookie);
      let body: string | undefined;
      if (mutation) {
        const input = await readBoundedJson(request, options.maxRequestBytes, controller.signal);
        if (!record(input)) return refuse(404);
        if (operation === "sign-in") {
          if (
            Object.keys(input).sort().join(",") !== "email,password" ||
            typeof input.email !== "string" ||
            typeof input.password !== "string"
          )
            return refuse(404);
          body = JSON.stringify({ email: input.email, password: input.password });
          // The account's list of devices names this browser by it.
          const agent = request.headers.get("user-agent");
          if (agent) headers.set("user-agent", agent.slice(0, MAX_USER_AGENT_CHARS));
        } else {
          if (Object.keys(input).length !== 0) return refuse(404);
          body = "{}";
        }
        headers.set("content-type", "application/json");
      }
      controller.signal.throwIfAborted();
      const path =
        operation === "session"
          ? "get-session"
          : operation === "sign-in"
            ? "sign-in/email"
            : "sign-out";
      upstreamStarted = true;
      const upstream = await fetchAuth(
        new Request(new URL(`/api/auth/${path}`, options.upstreamUrl), {
          method: request.method,
          headers,
          body,
          redirect: "manual",
          signal: controller.signal,
        }),
      );
      upstreamResponse = upstream;
      if (upstream.status === 429) {
        await upstream.body?.cancel().catch(() => undefined);
        const response = refuse(429);
        const retryAfter =
          upstream.headers.get("x-retry-after") ?? upstream.headers.get("retry-after");
        if (
          retryAfter !== null &&
          /^[0-9]{1,16}$/.test(retryAfter) &&
          Number.isSafeInteger(Number(retryAfter))
        ) {
          response.headers.set("retry-after", String(Number(retryAfter)));
        }
        return response;
      }
      if (
        operation === "sign-in" &&
        upstream.status === 403 &&
        !upstream.headers.has("location") &&
        !upstream.redirected &&
        upstream.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ===
          "application/json"
      ) {
        let refusal: unknown;
        try {
          refusal = await readBoundedJson(upstream, options.maxResponseBytes, controller.signal);
        } catch {
          controller.signal.throwIfAborted();
          return refuse(401);
        }
        // Better Auth checks the password before EMAIL_NOT_VERIFIED. Expose only that fixed refusal.
        if (record(refusal) && refusal.code === "EMAIL_NOT_VERIFIED") {
          return Response.json({ ok: false, code: "EMAIL_NOT_VERIFIED" }, { status: 403 });
        }
      }
      if (upstream.status !== 200 || upstream.headers.has("location") || upstream.redirected) {
        await upstream.body?.cancel().catch(() => undefined);
        return refuse(upstream.status >= 400 && upstream.status < 500 ? 401 : 503);
      }
      if (
        upstream.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
        "application/json"
      ) {
        await upstream.body?.cancel().catch(() => undefined);
        return refuse(503);
      }
      const result = await readBoundedJson(upstream, options.maxResponseBytes, controller.signal);
      const setCookies = checkedCookies(upstream, operation);
      let output: unknown;
      if (operation === "session" && result === null) output = { user: null };
      else if (operation === "sign-out") {
        if (!record(result) || result.success !== true) return refuse(503);
        output = { ok: true };
      } else {
        const user = record(result)
          ? userProjection(result.user, operation === "session" && emailReads.has(request))
          : null;
        if (!user || !record(result)) return refuse(503);
        if (operation === "sign-in" && result.redirect !== false) return refuse(503);
        if (
          operation === "session" &&
          (!record(result.session) || result.session.userId !== user.id)
        )
          return refuse(503);
        output = operation === "sign-in" ? { ok: true, user } : { user };
      }
      const response = Response.json(output);
      for (const line of setCookies) response.headers.append("set-cookie", line);
      return response;
    } catch {
      return refuse(upstreamStarted ? 503 : 404);
    } finally {
      await upstreamResponse?.body?.cancel().catch(() => undefined);
      clearTimeout(deadline);
      request.signal.removeEventListener("abort", abort);
    }
  };
}
