import { namedAccountCookie } from "./namedAccountCookie";
import { readBoundedJson } from "@dohc/service-http";
import { NAMED_SESSION_CHECK_HEADER } from "@dohc/live-session-contract/named-session-check";
import {
  LIVE_UPDATE_IDENTIFIER_MAX_BYTES,
  parseLiveUpdateIdentifier,
} from "@dohc/live-session-contract/live-update-admission";
import { fromThisSite } from "./fetchSite";

// Quotes and backslashes double in JSON; other permitted identifier bytes do not expand.
const largestIdentifier = "\\".repeat(LIVE_UPDATE_IDENTIFIER_MAX_BYTES);
const minimumRequestBytes = Buffer.byteLength(JSON.stringify({ grantId: largestIdentifier }));
const minimumResponseBytes = Buffer.byteLength(
  JSON.stringify({
    userId: largestIdentifier,
    workspaceId: largestIdentifier,
    shareId: largestIdentifier,
    grantId: largestIdentifier,
  }),
);

export interface NamedLiveBrowserClientLimits {
  maxPendingRequests: number;
  maxRequestBytes: number;
  maxResponseBytes: number;
  timeoutMs: number;
}

export interface NamedLiveBrowserSessionContext {
  kind: "named";
  userId: string;
  workspaceId: string;
  shareId: string;
  grantId: string;
}

interface NamedLiveBrowserBootstrap {
  discriminator: string;
  expiresAtMs: number;
}

export function parseNamedLiveBrowserClientLimits(value: unknown): NamedLiveBrowserClientLimits {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(",") !==
      "maxPendingRequests,maxRequestBytes,maxResponseBytes,timeoutMs"
  ) {
    throw new TypeError("Invalid named browser transport limits.");
  }
  const limits = { ...value } as NamedLiveBrowserClientLimits;
  if (
    Object.values(limits).some((number) => !Number.isSafeInteger(number) || number <= 0) ||
    limits.timeoutMs > 2_147_483_647 ||
    limits.maxRequestBytes < minimumRequestBytes ||
    limits.maxResponseBytes < minimumResponseBytes
  ) {
    throw new TypeError("Invalid named browser transport limits.");
  }
  return limits;
}

export function createNamedLiveBrowserClient(options: {
  relayUrl: string;
  publicOrigin: string;
  exchangeKey: string;
  limits: NamedLiveBrowserClientLimits;
  fetchRelay: (request: Request) => Promise<Response>;
  /** How often the named gateway checks an open editor's session, which the relay's window follows. */
  checkIntervalMs?: number;
}) {
  const limits = parseNamedLiveBrowserClientLimits(options.limits);
  const origin = new URL(options.publicOrigin);
  if (
    origin.origin !== options.publicOrigin ||
    origin.protocol !== "https:" ||
    options.exchangeKey.length < 32
  ) {
    throw new TypeError("Named browser sessions require an HTTPS origin and relay exchange key.");
  }
  let pending = 0;
  const refusal = () => Response.json({ ok: false, error: "not found" }, { status: 404 });

  /** Null when the relay refuses, and "unavailable" when it is busy, unreachable or too slow. */
  function exchange(request: Request): Promise<NamedLiveBrowserBootstrap | "unavailable" | null>;
  function exchange(
    request: Request,
    discriminator: string,
  ): Promise<NamedLiveBrowserSessionContext | "unavailable" | null>;
  async function exchange(
    request: Request,
    discriminator?: string,
  ): Promise<NamedLiveBrowserBootstrap | NamedLiveBrowserSessionContext | "unavailable" | null> {
    if (request.signal.aborted || pending >= limits.maxPendingRequests) return null;
    pending++;
    const controller = new AbortController();
    const abort = () => controller.abort();
    request.signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, limits.timeoutMs);
    const cancelled = new Promise<"unavailable" | null>((resolve) =>
      controller.signal.addEventListener(
        "abort",
        () => resolve(request.signal.aborted ? null : "unavailable"),
        { once: true },
      ),
    );
    const work = (async (): Promise<
      NamedLiveBrowserBootstrap | NamedLiveBrowserSessionContext | "unavailable" | null
    > => {
      let response: Response | undefined;
      try {
        const cookie = namedAccountCookie(request.headers.get("cookie"), options.publicOrigin);
        if (!cookie) return null;
        let input: unknown;
        if (discriminator === undefined) {
          const value = await readBoundedJson(request, limits.maxRequestBytes, controller.signal);
          if (
            !value ||
            typeof value !== "object" ||
            Array.isArray(value) ||
            Object.keys(value).join(",") !== "grantId"
          )
            return null;
          input = {
            grantId: parseLiveUpdateIdentifier(
              (value as Record<string, unknown>).grantId,
              "grant ID",
            ),
          };
        } else {
          if (!/^[A-Za-z0-9_-]{12}$/u.test(discriminator)) return null;
          input = { discriminator };
        }
        const body = JSON.stringify(input);
        if (Buffer.byteLength(body) > limits.maxRequestBytes) return null;
        const asked = options.fetchRelay(
          new Request(
            new URL(
              discriminator === undefined
                ? "/sync/live/named-sessions"
                : "/sync/live/named-sessions/resolve",
              options.relayUrl,
            ),
            {
              method: "POST",
              redirect: "manual",
              signal: controller.signal,
              body,
              headers: {
                "content-type": "application/json",
                cookie,
                origin: options.publicOrigin,
                "x-dohc-relay-exchange-key": options.exchangeKey,
                ...(discriminator === undefined || options.checkIntervalMs === undefined
                  ? {}
                  : { [NAMED_SESSION_CHECK_HEADER]: String(options.checkIntervalMs) }),
              },
            },
          ),
        );
        response = await asked.catch(() => undefined);
        controller.signal.throwIfAborted();
        if (!response) return "unavailable";
        if (response.redirected || response.headers.has("location")) return null;
        if (response.status >= 500 || response.status === 429) return "unavailable";
        if (
          response.status !== 200 ||
          response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
            "application/json"
        )
          return null;
        const result = await readBoundedJson(response, limits.maxResponseBytes, controller.signal);
        if (!result || typeof result !== "object" || Array.isArray(result)) return null;
        const record = result as Record<string, unknown>;
        if (discriminator === undefined) {
          const expiresAtMs = record.expiresAtMs;
          if (
            Object.keys(record).sort().join(",") !== "discriminator,expiresAtMs" ||
            typeof record.discriminator !== "string" ||
            !/^[A-Za-z0-9_-]{12}$/u.test(record.discriminator) ||
            typeof expiresAtMs !== "number" ||
            !Number.isSafeInteger(expiresAtMs) ||
            expiresAtMs <= 0
          )
            return null;
          return { discriminator: record.discriminator, expiresAtMs };
        } else {
          if (Object.keys(record).sort().join(",") !== "grantId,shareId,userId,workspaceId")
            return null;
          return {
            kind: "named",
            userId: parseLiveUpdateIdentifier(record.userId, "named session context"),
            workspaceId: parseLiveUpdateIdentifier(record.workspaceId, "named session context"),
            shareId: parseLiveUpdateIdentifier(record.shareId, "named session context"),
            grantId: parseLiveUpdateIdentifier(record.grantId, "named session context"),
          };
        }
      } catch {
        return null;
      } finally {
        await response?.body?.cancel().catch(() => undefined);
        pending--;
        clearTimeout(timer);
        request.signal.removeEventListener("abort", abort);
      }
    })();
    return Promise.race([work, cancelled]);
  }

  return {
    async bootstrap(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (
        url.pathname !== "/api/live/named-session" ||
        url.search ||
        request.method !== "POST" ||
        request.headers.get("host") !== origin.host ||
        request.headers.get("origin") !== options.publicOrigin ||
        !fromThisSite(request) ||
        request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
          "application/json"
      )
        return refusal();
      const result = await exchange(request);
      if (result === "unavailable")
        return Response.json({ ok: false, error: "unavailable" }, { status: 503 });
      return result ? Response.json(result) : refusal();
    },
    async resolve(
      request: Request,
      discriminator: string,
    ): Promise<NamedLiveBrowserSessionContext | null> {
      const context = await exchange(request, discriminator);
      return context === "unavailable" ? null : context;
    },
  };
}
