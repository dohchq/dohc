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
import {
  parseNamedLiveBrowserClientLimits,
  type NamedLiveBrowserClientLimits,
} from "./namedLiveBrowserClient";
import { createAccountDoor, createNamedRelayCalls } from "./namedRelayCalls";
import { isSessionDiscriminator } from "./sessionDiscriminator";

export function createNamedLiveTicketClient(options: {
  relayUrl: string;
  publicOrigin: string;
  exchangeKey: string;
  limits: NamedLiveBrowserClientLimits;
  fetchRelay(request: Request): Promise<Response>;
}) {
  const limits = parseNamedLiveBrowserClientLimits(options.limits),
    door = createAccountDoor(options, "Invalid named live ticket transport.");
  const refusal = () => Response.json({ ok: false, error: "not found" }, { status: 404 });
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
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (
      url.pathname !== "/api/live/named-ticket" ||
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
        Object.keys(input).sort().join() !== "discriminator,objectId"
      )
        return refusal();
      const value = input as Record<string, unknown>;
      if (typeof value.discriminator !== "string" || !isSessionDiscriminator(value.discriminator))
        return refusal();
      const body = JSON.stringify({
        discriminator: value.discriminator,
        objectId: parseLiveUpdateIdentifier(value.objectId, "object ID"),
      });
      if (Buffer.byteLength(body) > limits.maxRequestBytes) return refusal();
      const response = await relay(
        door.relayRequest("/sync/live/named-tickets", { method: "POST", signal, cookie, body }),
      );
      if (response.redirected || response.headers.has("location")) return refusal();
      const refused = () =>
        response.status >= 500 || response.status === 429 ? unavailable() : refusal();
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
      if (
        !parsed ||
        typeof parsed !== "object" ||
        Array.isArray(parsed) ||
        Object.keys(parsed).sort().join() !== "expiresAtMs,token"
      )
        return refusal();
      const result = parsed as Record<string, unknown>;
      parseLiveTicketToken(result.token);
      const token = result.token as string;
      if (
        typeof result.expiresAtMs !== "number" ||
        !Number.isSafeInteger(result.expiresAtMs) ||
        result.expiresAtMs <= Date.now()
      )
        return refusal();
      return Response.json(
        { token, expiresAtMs: result.expiresAtMs },
        { headers: { "cache-control": "private, no-store" } },
      );
    });
  };
}
