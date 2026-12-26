import { parseNamedLiveBrowserClientLimits } from "./namedLiveBrowserClient";
import {
  type NamedClientOptions,
  createAccountDoor,
  createNamedRelayCalls,
  refuse,
  liveUnavailable as unavailable,
} from "./namedRelayCalls";
import { asRecord, isRecord } from "@dohc/workspace-core/records";
import { readBoundedJson } from "@dohc/service-http";
import { parseLiveUpdateIdentifier } from "@dohc/live-session-contract/live-update-admission";
import { liveDocumentKindForPath } from "@dohc/workspace-contracts/live-documents";
import { namedAccountCookie } from "./namedAccountCookie";

export const OWNER_OPEN_PATH = "/api/live/owner-open";
const REFUSAL_CODE = /^[a-z][a-z_-]{0,63}$/u;

/**
 * A workspace's owner opens a page for editing in a browser as their phone
 * does, through the relay's page open, which answers with a ticket for the
 * owner's live socket. The relay finds the person from the account cookie.
 */
export function createOwnerLiveClient(options: NamedClientOptions) {
  const limits = parseNamedLiveBrowserClientLimits(options.limits);
  const door = createAccountDoor(options, "Invalid owner live transport.");
  const calls = createNamedRelayCalls({
    maxPending: limits.maxPendingRequests,
    timeoutMs: limits.timeoutMs,
    refuse,
    unavailable,
    fetchRelay: (input) => options.fetchRelay(input),
  });
  const answer = (body: unknown, status = 200) =>
    Response.json(body, { status, headers: { "cache-control": "private, no-store" } });
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.pathname !== OWNER_OPEN_PATH || request.method !== "POST" || !door.admits(request))
      return refuse();
    const cookie = namedAccountCookie(request.headers.get("cookie"), options.publicOrigin);
    if (!cookie) return refuse();
    if (calls.full) return unavailable();
    return calls.run(request, async (signal, relay) => {
      const input = await readBoundedJson(request, limits.maxRequestBytes, signal);
      if (
        !isRecord(input) ||
        !["path,workspaceId", "expectedObjectId,path,workspaceId"].includes(
          Object.keys(input).sort().join(),
        )
      )
        return refuse();
      if (typeof input.path !== "string" || liveDocumentKindForPath(input.path) !== "richdoc")
        return refuse();
      const body = JSON.stringify({
        path: input.path,
        // The page a canvas shows. The relay refuses another page at the same path before it opens anything.
        ...("expectedObjectId" in input
          ? { expectedObjectId: parseLiveUpdateIdentifier(input.expectedObjectId, "object ID") }
          : {}),
      });
      const response = await relay(
        door.relayRequest(
          `/sync/${encodeURIComponent(parseLiveUpdateIdentifier(input.workspaceId, "workspace ID"))}/ops/openPage`,
          { method: "POST", signal, cookie, body },
        ),
      );
      const kind = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
      if (response.redirected || response.headers.has("location")) return refuse();
      if (response.status >= 500 || response.status === 429) return unavailable();
      if (response.status !== 200 || kind !== "application/json") return refuse();
      const parsed = await readBoundedJson(response, limits.maxResponseBytes, signal);
      if (!isRecord(parsed)) return refuse();
      const result = parsed.ok === true ? asRecord(parsed.result) : null;
      if (result?.status === "preparing") return answer({ preparing: true });
      if (result?.status === "refused")
        return typeof result.reason === "string" && REFUSAL_CODE.test(result.reason)
          ? answer({ ok: false, code: result.reason }, 409)
          : refuse();
      if (result?.status !== "ready") return refuse();
      const { objectId, lineageClaimId, ticket: token, editorLimits } = result;
      return answer({ objectId, lineageClaimId, token, limits: editorLimits });
    });
  };
}
