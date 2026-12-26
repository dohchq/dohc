import { parseNamedLiveBrowserClientLimits } from "./namedLiveBrowserClient";
import {
  type NamedClientOptions,
  createAccountDoor,
  createNamedRelayCalls,
  refuse,
  liveUnavailable as unavailable,
} from "./namedRelayCalls";
import { isRecord } from "@dohc/workspace-core/records";
import { readBoundedJson } from "@dohc/service-http";
import { parseLiveTicketToken } from "@dohc/live-session-contract/live-ticket";
import { parseLiveUpdateIdentifier } from "@dohc/live-session-contract/live-update-admission";
import {
  LINK_REFUSALS,
  NAMED_LIVE_STOPPED,
  NAMED_LIVE_STOPPED_STATUS,
  isNamedLiveStopped,
  linkRefusalBody,
  parseLinkRefusal,
} from "@dohc/security-contract/link-refusal";
import { namedAccountCookie } from "./namedAccountCookie";
import { isSessionDiscriminator } from "./sessionDiscriminator";

export function createNamedLiveTicketClient(options: NamedClientOptions) {
  const limits = parseNamedLiveBrowserClientLimits(options.limits),
    door = createAccountDoor(options, "Invalid named live ticket transport.");
  const calls = createNamedRelayCalls({
    maxPending: limits.maxPendingRequests,
    timeoutMs: limits.timeoutMs,
    refuse,
    unavailable,
    fetchRelay: (input) => options.fetchRelay(input),
  });
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (
      url.pathname !== "/api/live/named-ticket" ||
      request.method !== "POST" ||
      !door.admits(request)
    )
      return refuse();
    const cookie = namedAccountCookie(request.headers.get("cookie"), options.publicOrigin);
    if (!cookie) return refuse();
    if (calls.full) return unavailable();
    return calls.run(request, async (signal, relay) => {
      const input = await readBoundedJson(request, limits.maxRequestBytes, signal);
      if (!isRecord(input) || Object.keys(input).sort().join() !== "discriminator,objectId")
        return refuse();
      if (typeof input.discriminator !== "string" || !isSessionDiscriminator(input.discriminator))
        return refuse();
      const body = JSON.stringify({
        discriminator: input.discriminator,
        objectId: parseLiveUpdateIdentifier(input.objectId, "object ID"),
      });
      const response = await relay(
        door.relayRequest("/sync/live/named-tickets", { method: "POST", signal, cookie, body }),
      );
      if (response.redirected || response.headers.has("location")) return refuse();
      const refused = () =>
        response.status >= 500 || response.status === 429 ? unavailable() : refuse();
      if (
        ![200, NAMED_LIVE_STOPPED_STATUS, LINK_REFUSALS.link_live_starting.status].includes(
          response.status,
        ) ||
        response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
          "application/json"
      )
        return refused();
      if (response.status !== 200) {
        const value = await readBoundedJson(response, limits.maxResponseBytes, signal).catch(
          () => null,
        );
        const headers = { "cache-control": "private, no-store" };
        if (isNamedLiveStopped(value, response.status))
          return Response.json(NAMED_LIVE_STOPPED, { status: NAMED_LIVE_STOPPED_STATUS, headers });
        return parseLinkRefusal(value, response.status) === "link_live_starting"
          ? Response.json(linkRefusalBody("link_live_starting"), { status: 503, headers })
          : refused();
      }
      const parsed = await readBoundedJson(response, limits.maxResponseBytes, signal);
      if (!isRecord(parsed) || Object.keys(parsed).sort().join() !== "expiresAtMs,token")
        return refuse();
      parseLiveTicketToken(parsed.token);
      const token = parsed.token as string;
      if (
        typeof parsed.expiresAtMs !== "number" ||
        !Number.isSafeInteger(parsed.expiresAtMs) ||
        parsed.expiresAtMs <= Date.now()
      )
        return refuse();
      return Response.json(
        { token, expiresAtMs: parsed.expiresAtMs },
        { headers: { "cache-control": "private, no-store" } },
      );
    });
  };
}
