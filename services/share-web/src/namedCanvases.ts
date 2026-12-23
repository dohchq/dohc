import { readBoundedJson } from "@dohc/service-http";
import { BrowserCanvases } from "@dohc/workspace-contracts/canvas-view";
import { namedAccountCookie } from "./namedAccountCookie";
import {
  parseNamedLiveBrowserClientLimits,
  type NamedLiveBrowserClientLimits,
} from "./namedLiveBrowserClient";
import { createAccountDoor, createNamedRelayCalls } from "./namedRelayCalls";

export const NAMED_CANVASES_API = "/api/named/canvases";
const REQUEST_BYTES = 4096;
// One layout is at most 2 MiB. The rest names the other canvases and where its widgets open.
const RESPONSE_BYTES = 8 * 1024 * 1024;
const headers = { "cache-control": "private, no-store" };

/** Opens one canvas of a workspace the signed-in browser's account owns. */
export function createNamedCanvasesClient(options: {
  relayUrl: string;
  publicOrigin: string;
  exchangeKey: string;
  limits: NamedLiveBrowserClientLimits;
  fetchRelay(request: Request): Promise<Response>;
}) {
  const limits = parseNamedLiveBrowserClientLimits(options.limits),
    door = createAccountDoor(options, "Invalid named canvases configuration.");
  const refusal = (status: number, error: string, code?: string) =>
    Response.json({ ok: false, error, ...(code ? { code } : {}) }, { status, headers });
  const refuse = () => refusal(404, "not found");
  const unavailable = () => new Response(null, { status: 503, headers });
  const calls = createNamedRelayCalls({
    maxPending: limits.maxPendingRequests,
    timeoutMs: limits.timeoutMs,
    unrefDeadline: false,
    refuse,
    unavailable,
    fetchRelay: options.fetchRelay,
  });
  return async (request: Request): Promise<Response> => {
    if (
      new URL(request.url).pathname !== NAMED_CANVASES_API ||
      request.method !== "POST" ||
      !door.admits(request)
    )
      return refuse();
    const cookie = namedAccountCookie(request.headers.get("cookie"), options.publicOrigin);
    if (!cookie) return refusal(401, "signed out", "signed_out");
    if (calls.full) return refusal(429, "too many requests", "share_access_rate_limited");
    return calls.run(request, async (signal, relay) => {
      // The relay checks the fields. An invitation has no canvas read yet, so it refuses a `grantId`.
      const input = await readBoundedJson(request, REQUEST_BYTES, signal);
      const response = await relay(
        door.relayRequest("/sync/live/named-canvases", {
          method: "POST",
          signal,
          cookie,
          body: JSON.stringify(input),
        }),
      );
      if (response.redirected || response.headers.has("location")) return refuse();
      if (response.status >= 500 || response.status === 429) return unavailable();
      if (response.status === 413) {
        // The relay says which limit this home is past and by how much.
        const { error } = (await readBoundedJson(response, REQUEST_BYTES, signal).catch(
          () => ({}),
        )) as { error?: unknown };
        return refusal(413, typeof error === "string" ? error : "too large", "too_many_canvases");
      }
      if (
        response.status !== 200 ||
        response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
          "application/json"
      )
        return refuse();
      const answer = BrowserCanvases.safeParse(
        await readBoundedJson(response, RESPONSE_BYTES, signal),
      );
      return answer.success ? Response.json(answer.data, { status: 200, headers }) : refuse();
    });
  };
}
