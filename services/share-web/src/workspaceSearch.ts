import { readBoundedJson } from "@dohc/service-http";
import { BrowserSearch } from "@dohc/workspace-contracts/browser-search";
import { WORKSPACE_SEARCH_API } from "../viewer/src/workspacesWire";
import { workspaceId as validWorkspaceId } from "../viewer/src/workspaceTarget";
import { namedAccountCookie } from "./namedAccountCookie";
import {
  parseNamedLiveBrowserClientLimits,
  type NamedLiveBrowserClientLimits,
} from "./namedLiveBrowserClient";
import { createAccountDoor, createNamedRelayCalls } from "./namedRelayCalls";

const REQUEST_BYTES = 4096;
// 20 pages, each with a path, a title and a short passage.
const RESPONSE_BYTES = 256 * 1024;
// The relay gives a search 12 seconds, so its own answer arrives before this gives up.
const TIMEOUT_MS = 15_000;
const headers = { "cache-control": "private, no-store" };

/** Searches a workspace the signed-in browser's account owns. The relay decides what the account may find. */
export function createWorkspaceSearchClient(options: {
  relayUrl: string;
  publicOrigin: string;
  exchangeKey: string;
  limits: NamedLiveBrowserClientLimits;
  fetchRelay(request: Request): Promise<Response>;
}) {
  const limits = parseNamedLiveBrowserClientLimits(options.limits),
    door = createAccountDoor(options, "Invalid workspace search configuration.");
  const refusal = (status: number, code: string) =>
    Response.json({ ok: false, code }, { status, headers });
  const refuse = () => refusal(404, "not_found");
  const unavailable = () => refusal(503, "unavailable");
  const calls = createNamedRelayCalls({
    maxPending: limits.maxPendingRequests,
    timeoutMs: Math.max(limits.timeoutMs, TIMEOUT_MS),
    unrefDeadline: false,
    refuse,
    unavailable,
    fetchRelay: options.fetchRelay,
  });
  return async (request: Request): Promise<Response> => {
    if (
      new URL(request.url).pathname !== WORKSPACE_SEARCH_API ||
      request.method !== "POST" ||
      !door.admits(request)
    )
      return refuse();
    const cookie = namedAccountCookie(request.headers.get("cookie"), options.publicOrigin);
    if (!cookie) return refusal(401, "signed_out");
    if (calls.full) return unavailable();
    return calls.run(request, async (signal, relay) => {
      const input = (await readBoundedJson(request, REQUEST_BYTES, signal)) as {
        workspaceId?: unknown;
        query?: unknown;
      } | null;
      const id =
        typeof input?.workspaceId === "string" ? validWorkspaceId(input.workspaceId) : null;
      if (!id || typeof input?.query !== "string") return refuse();
      const response = await relay(
        door.relayRequest(`/sync/${encodeURIComponent(id)}/ops/searchWorkspace`, {
          method: "POST",
          signal,
          cookie,
          body: JSON.stringify({ query: input.query }),
        }),
      );
      if (response.status === 404) return refuse();
      // Anything else the relay did not answer in full means the search did not happen, never that nothing matched.
      if (response.status !== 200 || response.redirected || response.headers.has("location"))
        return unavailable();
      const answer = BrowserSearch.safeParse(
        await readBoundedJson(response, RESPONSE_BYTES, signal).catch(() => null),
      );
      return answer.success ? Response.json(answer.data, { headers }) : unavailable();
    });
  };
}
