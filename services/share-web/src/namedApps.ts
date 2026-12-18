import { readBoundedJson } from "@dohc/service-http";
import { namedAccountCookie } from "./namedAccountCookie";
import {
  parseNamedLiveBrowserClientLimits,
  type NamedLiveBrowserClientLimits,
} from "./namedLiveBrowserClient";
import { createNamedRelayCalls } from "./namedRelayCalls";
import { fromThisSite } from "./fetchSite";

export const NAMED_APPS_API = "/api/named/apps";
const REQUEST_BYTES = 4096;
const RESPONSE_BYTES = 512 * 1024;
const APP_URL_PATTERN = /^\/s\/apps\/[A-Za-z0-9_-]{1,128}\/[a-f0-9]{64}$/;
const cacheHeaders = { "cache-control": "private, no-store" };

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Lists the Workspace Publications and Member apps reachable by a signed-in
 * browser page for an owned workspace (`workspaceId`) or joined workspace
 * (`grantId`).
 */
export function createNamedAppsClient(options: {
  relayUrl: string;
  publicOrigin: string;
  exchangeKey: string;
  limits: NamedLiveBrowserClientLimits;
  fetchRelay(request: Request): Promise<Response>;
}) {
  const limits = parseNamedLiveBrowserClientLimits(options.limits),
    origin = new URL(options.publicOrigin);
  if (
    origin.protocol !== "https:" ||
    origin.origin !== options.publicOrigin ||
    options.exchangeKey.length < 32
  ) {
    throw new TypeError("Invalid named Apps configuration.");
  }
  const refuse = () =>
    Response.json({ ok: false, error: "not found" }, { status: 404, headers: cacheHeaders });
  const unavailable = () => new Response(null, { status: 503, headers: cacheHeaders });
  const calls = createNamedRelayCalls({
    maxPending: limits.maxPendingRequests,
    timeoutMs: limits.timeoutMs,
    unrefDeadline: false,
    refuse,
    unavailable,
    fetchRelay: options.fetchRelay,
  });
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (
      url.pathname !== NAMED_APPS_API ||
      url.search ||
      request.method !== "POST" ||
      request.signal.aborted ||
      request.headers.get("host") !== origin.host ||
      !fromThisSite(request) ||
      request.headers.get("origin") !== options.publicOrigin ||
      request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
        "application/json"
    ) {
      return refuse();
    }
    const cookie = namedAccountCookie(request.headers.get("cookie"), options.publicOrigin);
    if (!cookie) {
      return Response.json(
        { ok: false, error: "signed out", code: "signed_out" },
        { status: 401, headers: cacheHeaders },
      );
    }
    if (calls.full) {
      return Response.json(
        { ok: false, error: "too many requests", code: "share_access_rate_limited" },
        { status: 429, headers: cacheHeaders },
      );
    }
    return calls.run(request, async (signal, relay) => {
      const input = await readBoundedJson(request, REQUEST_BYTES, signal);
      const keys = record(input) ? Object.keys(input) : [];
      if (
        !record(input) ||
        keys.length !== 1 ||
        (keys[0] !== "grantId" && keys[0] !== "workspaceId") ||
        typeof input[keys[0]!] !== "string"
      ) {
        return refuse();
      }
      const response = await relay(
        new Request(new URL("/sync/live/named-apps", options.relayUrl), {
          method: "POST",
          redirect: "manual",
          signal,
          body: JSON.stringify(input),
          headers: {
            cookie,
            origin: options.publicOrigin,
            "x-dohc-relay-exchange-key": options.exchangeKey,
            "content-type": "application/json",
          },
        }),
      );
      if (response.redirected || response.headers.has("location")) return refuse();
      if (response.status >= 500 || response.status === 429) return unavailable();
      if (
        response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
          "application/json" ||
        response.status !== 200
      ) {
        return refuse();
      }
      const result = await readBoundedJson(response, RESPONSE_BYTES, signal);
      if (
        !record(result) ||
        Object.keys(result).sort().join() !== "apps,ok,workspaceId" ||
        result.ok !== true ||
        typeof result.workspaceId !== "string" ||
        !Array.isArray(result.apps) ||
        !result.apps.every(
          (item) =>
            record(item) &&
            Object.keys(item).sort().join() === "authorName,kind,name,publicationId,url" &&
            typeof item.publicationId === "string" &&
            typeof item.name === "string" &&
            (item.kind === "workspace" || item.kind === "member") &&
            (item.authorName === null || typeof item.authorName === "string") &&
            typeof item.url === "string" &&
            APP_URL_PATTERN.test(item.url) &&
            item.url === `/s/apps/${result.workspaceId}/${item.publicationId}`,
        )
      ) {
        return refuse();
      }
      return Response.json(result, { status: 200, headers: cacheHeaders });
    });
  };
}
