import { createLiveGateway, type LiveGatewayLimits } from "../liveGateway.js";
import { createNamedLiveRelayRoute, namedLiveGatewayRequest } from "../namedLiveRelayRoute.js";
import type { createShareWebApplication } from "../server.js";

export function namedTestGateway(
  application: ReturnType<typeof createShareWebApplication>,
  {
    publicOrigin,
    relayUrl,
    exchangeKey,
    limits,
    handshakeTimeoutMs,
  }: {
    publicOrigin: string;
    relayUrl: string;
    exchangeKey: string;
    limits: LiveGatewayLimits;
    handshakeTimeoutMs: number;
  },
) {
  return createLiveGateway({
    publicOrigin,
    publicHosts: new Set([new URL(publicOrigin).host]),
    limits,
    resolveSession: async (request, discriminator, signal) => {
      const authenticated = namedLiveGatewayRequest(request, publicOrigin, signal);
      return authenticated
        ? application.resolveNamedBrowserSession(authenticated, discriminator)
        : null;
    },
    openHostRoute: createNamedLiveRelayRoute({
      relayUrl,
      publicOrigin,
      exchangeKey,
      handshakeTimeoutMs,
    }),
  });
}
