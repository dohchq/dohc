import { namedAccountCookie } from "./namedAccountCookie";
import { readBoundedJson } from "@dohc/service-http";
import { NAMED_SESSION_CHECK_HEADER } from "@dohc/live-session-contract/named-session-check";
import {
  LIVE_UPDATE_IDENTIFIER_MAX_BYTES,
  parseLiveUpdateIdentifier,
} from "@dohc/live-session-contract/live-update-admission";
import { isRecord } from "@dohc/workspace-core/records";
import {
  createAccountDoor,
  createNamedRelayCalls,
  type NamedClientOptions,
  refuse,
  liveUnavailable,
} from "./namedRelayCalls";
import { isSessionDiscriminator } from "./sessionDiscriminator";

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

export function createNamedLiveBrowserClient(
  options: NamedClientOptions & {
    /** How often the named gateway checks an open editor's session, which the relay's window follows. */
    checkIntervalMs?: number;
  },
) {
  const limits = parseNamedLiveBrowserClientLimits(options.limits);
  const door = createAccountDoor(
    options,
    "Named browser sessions require an HTTPS origin and relay exchange key.",
  );
  type Answer = NamedLiveBrowserBootstrap | NamedLiveBrowserSessionContext | "unavailable" | null;
  const calls = createNamedRelayCalls<Answer>({
    maxPending: limits.maxPendingRequests,
    timeoutMs: limits.timeoutMs,
    refuse: () => null,
    unavailable: () => "unavailable",
    fetchRelay: options.fetchRelay,
  });

  /** Null when the relay refuses, and "unavailable" when it is busy, unreachable or too slow. */
  function exchange(request: Request): Promise<NamedLiveBrowserBootstrap | "unavailable" | null>;
  function exchange(
    request: Request,
    discriminator: string,
  ): Promise<NamedLiveBrowserSessionContext | "unavailable" | null>;
  async function exchange(request: Request, discriminator?: string): Promise<Answer> {
    if (request.signal.aborted) return null;
    const cookie = namedAccountCookie(request.headers.get("cookie"), options.publicOrigin);
    if (!cookie) return null;
    if (calls.full) return "unavailable";
    return calls.run(request, async (signal, relay): Promise<Answer> => {
      let input: unknown;
      if (discriminator === undefined) {
        const value = await readBoundedJson(request, limits.maxRequestBytes, signal);
        if (!isRecord(value) || Object.keys(value).join(",") !== "grantId") return null;
        input = {
          grantId: parseLiveUpdateIdentifier(value.grantId, "grant ID"),
        };
      } else {
        if (!isSessionDiscriminator(discriminator)) return null;
        input = { discriminator };
      }
      const upstream = door.relayRequest(
        discriminator === undefined
          ? "/sync/live/named-sessions"
          : "/sync/live/named-sessions/resolve",
        { method: "POST", signal, cookie, body: JSON.stringify(input) },
      );
      if (discriminator !== undefined && options.checkIntervalMs !== undefined)
        upstream.headers.set(NAMED_SESSION_CHECK_HEADER, String(options.checkIntervalMs));
      const response = await relay(upstream);
      if (response.redirected || response.headers.has("location")) return null;
      if (response.status >= 500 || response.status === 429) return "unavailable";
      if (
        response.status !== 200 ||
        response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
          "application/json"
      )
        return null;
      const record = await readBoundedJson(response, limits.maxResponseBytes, signal);
      if (!isRecord(record)) return null;
      if (discriminator === undefined) {
        const expiresAtMs = record.expiresAtMs;
        if (
          Object.keys(record).sort().join(",") !== "discriminator,expiresAtMs" ||
          typeof record.discriminator !== "string" ||
          !isSessionDiscriminator(record.discriminator) ||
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
    });
  }

  return {
    async bootstrap(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (
        url.pathname !== "/api/live/named-session" ||
        request.method !== "POST" ||
        !door.admits(request)
      )
        return refuse();
      const result = await exchange(request);
      if (result === "unavailable") return liveUnavailable();
      return result ? Response.json(result) : refuse();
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
