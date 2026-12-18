import { readBoundedJson } from "@dohc/service-http";
import {
  parseBrowserWorkspaceList,
  parseWorkspaceJoinPreview,
  parseWorkspaceJoinResult,
  WORKSPACE_MEMBER_ROUTES,
} from "@dohc/security-contract/workspace-members";
import {
  isJoinToken,
  JOIN_API,
  JOIN_REFUSAL_STATUS,
  type JoinRefusal,
  WORKSPACES_API,
} from "../viewer/src/joinWire";
import { namedAccountCookie } from "./namedAccountCookie";
import {
  parseNamedLiveBrowserClientLimits,
  type NamedLiveBrowserClientLimits,
} from "./namedLiveBrowserClient";
import { createAccountDoor, createNamedRelayCalls } from "./namedRelayCalls";

const ROUTES = {
  [JOIN_API.preview]: {
    relay: WORKSPACE_MEMBER_ROUTES.joinPreview,
    parse: parseWorkspaceJoinPreview,
  },
  [JOIN_API.join]: { relay: WORKSPACE_MEMBER_ROUTES.join, parse: parseWorkspaceJoinResult },
} as const;

// The relay's refusal codes for an invite link, by what the page tells the person.
const RELAY_CODES: Record<string, JoinRefusal> = {
  member_removed: "removed",
  workspace_full: "full",
};

const headers = { "cache-control": "private, no-store" };
const refusal = (code: JoinRefusal) =>
  Response.json({ ok: false, code }, { status: JOIN_REFUSAL_STATUS[code], headers });
const contentType = (response: Response | Request) =>
  response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();

/**
 * Forwards a signed-in browser's invite-link preview and join, and its list of
 * workspaces, to the relay.
 * The token stays in the request body; the relay derives the account from the
 * forwarded session cookie, never from anything the browser names.
 */
export function createWorkspaceJoinClient(options: {
  relayUrl: string;
  publicOrigin: string;
  exchangeKey: string;
  limits: NamedLiveBrowserClientLimits;
  fetchRelay(request: Request): Promise<Response>;
}) {
  const limits = parseNamedLiveBrowserClientLimits(options.limits);
  const door = createAccountDoor(options, "Invalid workspace join configuration.");
  const refuse = () => Response.json({ ok: false, error: "not found" }, { status: 404, headers });
  const calls = createNamedRelayCalls({
    maxPending: limits.maxPendingRequests,
    timeoutMs: limits.timeoutMs,
    unrefDeadline: false,
    refuse,
    unavailable: () => refusal("unavailable"),
    fetchRelay: (input) => options.fetchRelay(input),
  });
  const listWorkspaces = (request: Request): Promise<Response> | Response => {
    if (request.method !== "GET" || new URL(request.url).search || !door.admits(request))
      return refuse();
    if (calls.full) return refusal("unavailable");
    const cookie = namedAccountCookie(request.headers.get("cookie"), options.publicOrigin);
    if (!cookie) return refusal("signed_out");
    return calls.run(request, async (signal, relay) => {
      const response = await relay(
        door.relayRequest(WORKSPACE_MEMBER_ROUTES.browserWorkspaces, {
          method: "GET",
          signal,
          cookie,
        }),
      );
      if (response.redirected || response.headers.has("location")) return refusal("unavailable");
      if (response.status === 401) return refusal("signed_out");
      if (response.status !== 200 || contentType(response) !== "application/json")
        return refusal("unavailable");
      const result = parseBrowserWorkspaceList(
        await readBoundedJson(response, limits.maxResponseBytes, signal),
      );
      return result ? Response.json(result, { headers }) : refusal("unavailable");
    });
  };
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.pathname === WORKSPACES_API) return await listWorkspaces(request);
    const route = (ROUTES as Record<string, (typeof ROUTES)[keyof typeof ROUTES] | undefined>)[
      url.pathname
    ];
    if (!route || request.method !== "POST" || !door.admits(request)) return refuse();
    if (calls.full) return refusal("unavailable");
    const cookie = namedAccountCookie(request.headers.get("cookie"), options.publicOrigin);
    if (!cookie) return refusal("signed_out");
    return calls.run(request, async (signal, relay) => {
      const input = await readBoundedJson(request, limits.maxRequestBytes, signal);
      if (
        !input ||
        typeof input !== "object" ||
        Array.isArray(input) ||
        Object.keys(input).join() !== "token"
      )
        return refuse();
      const token = (input as Record<string, unknown>).token;
      if (!isJoinToken(token)) return refuse();
      const response = await relay(
        door.relayRequest(route.relay, {
          method: "POST",
          signal,
          cookie,
          body: JSON.stringify({ token }),
        }),
      );
      if (response.redirected || response.headers.has("location")) return refusal("unavailable");
      if (response.status === 401) return refusal("signed_out");
      if (response.status !== 200) {
        const body =
          contentType(response) === "application/json"
            ? await readBoundedJson(response, limits.maxResponseBytes, signal).catch(() => null)
            : null;
        const code =
          body && typeof body === "object" && "code" in body && typeof body.code === "string"
            ? RELAY_CODES[body.code]
            : undefined;
        if (code) return refusal(code);
        // A reset or unknown token reads as a missing link.
        if (response.status === 404) return refusal("link_off");
        return refusal("unavailable");
      }
      if (contentType(response) !== "application/json") return refusal("unavailable");
      const result = route.parse(await readBoundedJson(response, limits.maxResponseBytes, signal));
      if (!result) return refusal("unavailable");
      return Response.json(result, { headers });
    });
  };
}
