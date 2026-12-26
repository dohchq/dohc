import { liveCookie, openLiveSocket } from "./linkLiveClient";
import type { IncomingMessage } from "node:http";
import type { LiveGatewayOptions } from "./liveGateway";
import { namedAccountCookie } from "./namedAccountCookie";

export function namedLiveGatewayRequest(
  request: IncomingMessage,
  publicOrigin: string,
  signal: AbortSignal,
): Request | null {
  const raw = liveCookie(request);
  const cookie = raw && namedAccountCookie(raw, publicOrigin);
  if (!cookie) return null;
  return new Request(new URL("/api/live", publicOrigin), {
    signal,
    headers: { cookie, origin: publicOrigin, host: new URL(publicOrigin).host },
  });
}

/** Only the configured relay can redeem the token and admit this paused socket. */
export function createNamedLiveRelayRoute(options: {
  relayUrl: string;
  publicOrigin: string;
  exchangeKey: string;
  handshakeTimeoutMs: number;
  /** The owner's browser reaches the relay's owner socket for the page its query names. */
  owner?: boolean;
}): LiveGatewayOptions["openHostRoute"] {
  const relay = new URL(options.relayUrl),
    origin = new URL(options.publicOrigin);
  if (
    !["http:", "https:"].includes(relay.protocol) ||
    relay.username ||
    relay.password ||
    relay.search ||
    relay.hash ||
    origin.protocol !== "https:" ||
    origin.origin !== options.publicOrigin ||
    options.exchangeKey.length < 32 ||
    !Number.isSafeInteger(options.handshakeTimeoutMs) ||
    options.handshakeTimeoutMs < 1 ||
    options.handshakeTimeoutMs > 2_147_483_647
  ) {
    throw new TypeError("Invalid named relay route configuration.");
  }
  return async (input, signal, receive) => {
    const request = namedLiveGatewayRequest(input.request, options.publicOrigin, signal);
    if (!request || signal.aborted) return null;
    const query = new URLSearchParams(
      options.owner ? input.discriminator : { session: input.discriminator },
    );
    const workspaceId = encodeURIComponent(query.get("workspaceId") ?? "");
    query.delete("workspaceId");
    const url = new URL(
      options.owner
        ? `/sync/workspaces/${workspaceId}/live/owner?${query}`
        : `/sync/live/named?${query}`,
      relay,
    );
    return openLiveSocket(
      url,
      input.ticketToken,
      {
        origin: options.publicOrigin,
        cookie: request.headers.get("cookie")!,
        "x-dohc-relay-exchange-key": options.exchangeKey,
      },
      options.handshakeTimeoutMs,
      signal,
      receive,
    );
  };
}
