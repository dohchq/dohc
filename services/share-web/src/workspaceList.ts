import { readBoundedJson } from "@dohc/service-http";
import {
  BROWSER_WORKSPACES_ROUTE,
  parseBrowserWorkspaceList,
} from "@dohc/security-contract/workspace-members";
import { WORKSPACES_API } from "../viewer/src/workspacesWire";
import { namedAccountCookie } from "./namedAccountCookie";
import {
  parseNamedLiveBrowserClientLimits,
  type NamedLiveBrowserClientLimits,
} from "./namedLiveBrowserClient";
import { createAccountDoor, createNamedRelayCalls } from "./namedRelayCalls";

const headers = { "cache-control": "private, no-store" };
const signedOut = () => Response.json({ ok: false, code: "signed_out" }, { status: 401, headers });
const unavailable = () =>
  Response.json({ ok: false, code: "unavailable" }, { status: 503, headers });
const contentType = (response: Response) =>
  response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();

/**
 * Forwards a signed-in browser's list of its own workspaces to the relay.
 * The relay derives the account from the forwarded session cookie, never from
 * anything the browser names.
 */
export function createWorkspaceListClient(options: {
  relayUrl: string;
  publicOrigin: string;
  exchangeKey: string;
  limits: NamedLiveBrowserClientLimits;
  fetchRelay(request: Request): Promise<Response>;
}) {
  const limits = parseNamedLiveBrowserClientLimits(options.limits);
  const door = createAccountDoor(options, "Invalid workspace list configuration.");
  const refuse = () => Response.json({ ok: false, error: "not found" }, { status: 404, headers });
  const calls = createNamedRelayCalls({
    maxPending: limits.maxPendingRequests,
    timeoutMs: limits.timeoutMs,
    unrefDeadline: false,
    refuse,
    unavailable,
    fetchRelay: (input) => options.fetchRelay(input),
  });
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (
      url.pathname !== WORKSPACES_API ||
      request.method !== "GET" ||
      url.search ||
      !door.admits(request)
    )
      return refuse();
    if (calls.full) return unavailable();
    const cookie = namedAccountCookie(request.headers.get("cookie"), options.publicOrigin);
    if (!cookie) return signedOut();
    return calls.run(request, async (signal, relay) => {
      const response = await relay(
        door.relayRequest(BROWSER_WORKSPACES_ROUTE, { method: "GET", signal, cookie }),
      );
      if (response.redirected || response.headers.has("location")) return unavailable();
      if (response.status === 401) return signedOut();
      if (response.status !== 200 || contentType(response) !== "application/json")
        return unavailable();
      const result = parseBrowserWorkspaceList(
        await readBoundedJson(response, limits.maxResponseBytes, signal),
      );
      // A page opened before workspace membership ended reads `joined` and fails without it.
      return result ? Response.json({ ...result, joined: [] }, { headers }) : unavailable();
    });
  };
}
