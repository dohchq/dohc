import { readBoundedJson } from "@dohc/service-http";
import { parseLiveUpdateIdentifier } from "@dohc/live-session-contract/live-update-admission";
import { liveDocumentKindForPath } from "@dohc/workspace-contracts/live-documents";
import { namedAccountCookie } from "./namedAccountCookie";
import {
  parseNamedLiveBrowserClientLimits,
  type NamedLiveBrowserClientLimits,
} from "./namedLiveBrowserClient";
import { createAccountDoor, createNamedRelayCalls } from "./namedRelayCalls";

export const OWNER_OPEN_PATH = "/api/live/owner-open";
const REFUSAL_CODE = /^[a-z][a-z_-]{0,63}$/u;

/**
 * A workspace's owner opens a page for editing in a browser as their phone
 * does, through the relay's page open, which answers with a ticket for the
 * owner's live socket. The relay finds the person from the account cookie.
 */
export function createOwnerLiveClient(options: {
  relayUrl: string;
  publicOrigin: string;
  exchangeKey: string;
  limits: NamedLiveBrowserClientLimits;
  fetchRelay(request: Request): Promise<Response>;
}) {
  const limits = parseNamedLiveBrowserClientLimits(options.limits);
  const door = createAccountDoor(options, "Invalid owner live transport.");
  const refusal = () =>
    Response.json(
      { ok: false, error: "not found" },
      { status: 404, headers: { "cache-control": "private, no-store" } },
    );
  const unavailable = () =>
    Response.json(
      { ok: false, error: "unavailable" },
      { status: 503, headers: { "cache-control": "private, no-store" } },
    );
  const calls = createNamedRelayCalls({
    maxPending: limits.maxPendingRequests,
    timeoutMs: limits.timeoutMs,
    unrefDeadline: true,
    refuse: refusal,
    unavailable,
    fetchRelay: (input) => options.fetchRelay(input),
  });
  const answer = (body: unknown, status = 200) =>
    Response.json(body, { status, headers: { "cache-control": "private, no-store" } });
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (
      url.pathname !== OWNER_OPEN_PATH ||
      request.method !== "POST" ||
      !door.admits(request) ||
      calls.full
    )
      return refusal();
    const cookie = namedAccountCookie(request.headers.get("cookie"), options.publicOrigin);
    if (!cookie) return refusal();
    return calls.run(request, async (signal, relay) => {
      const input = await readBoundedJson(request, limits.maxRequestBytes, signal);
      if (
        !input ||
        typeof input !== "object" ||
        Array.isArray(input) ||
        !["path,workspaceId", "expectedObjectId,path,workspaceId"].includes(
          Object.keys(input).sort().join(),
        )
      )
        return refusal();
      const value = input as Record<string, unknown>;
      if (typeof value.path !== "string" || liveDocumentKindForPath(value.path) !== "richdoc")
        return refusal();
      const body = JSON.stringify({
        path: value.path,
        // The page a canvas shows. The relay refuses another page at the same path before it opens anything.
        ...("expectedObjectId" in value
          ? { expectedObjectId: parseLiveUpdateIdentifier(value.expectedObjectId, "object ID") }
          : {}),
      });
      if (Buffer.byteLength(body) > limits.maxRequestBytes) return refusal();
      const response = await relay(
        door.relayRequest(
          `/sync/${encodeURIComponent(parseLiveUpdateIdentifier(value.workspaceId, "workspace ID"))}/ops/openPage`,
          { method: "POST", signal, cookie, body },
        ),
      );
      const kind = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
      if (response.redirected || response.headers.has("location")) return refusal();
      if (response.status >= 500 || response.status === 429) return unavailable();
      if (response.status !== 200 || kind !== "application/json") return refusal();
      const parsed = await readBoundedJson(response, limits.maxResponseBytes, signal);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return refusal();
      const row = parsed as Record<string, unknown>;
      const result = row.ok === true ? (row.result as Record<string, unknown> | null) : null;
      if (result?.status === "preparing") return answer({ preparing: true });
      if (result?.status === "refused")
        return typeof result.reason === "string" && REFUSAL_CODE.test(result.reason)
          ? answer({ ok: false, code: result.reason }, 409)
          : refusal();
      if (result?.status !== "ready") return refusal();
      const { objectId, lineageClaimId, ticket: token, editorLimits } = result;
      return answer({ objectId, lineageClaimId, token, limits: editorLimits });
    });
  };
}
