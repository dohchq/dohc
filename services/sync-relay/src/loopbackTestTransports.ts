import {
  loopbackDeclaredHttpsTransport,
  parseSafeOutboundHttpsUrl,
  SafeOutboundError,
  type DeclaredHttpsTransport,
  type SafeOutboundDestination,
  type SafeOutboundRequest,
  type SafeOutboundResponse,
} from "@dohc/service-http";

/**
 * End-to-end fixtures that send an app's declared HTTPS calls and the
 * owner's outbound webhooks to `origin` on this computer. Only with
 * NODE_ENV "test" and an origin; otherwise the relay sends as released.
 */
export function loopbackTestTransports(
  nodeEnv: string | undefined,
  origin: string | undefined,
): {
  appExternalTransport?: DeclaredHttpsTransport;
  resolveOutboundDestination?: (rawUrl: string) => Promise<SafeOutboundDestination>;
  sendOutboundRequest?: (request: SafeOutboundRequest, signal?: AbortSignal) => Promise<number>;
  readOutboundRequest?: (
    request: SafeOutboundRequest,
    signal?: AbortSignal,
  ) => Promise<SafeOutboundResponse>;
} {
  if (nodeEnv !== "test" || !origin) return {};
  const transport = loopbackDeclaredHttpsTransport(origin);
  return {
    appExternalTransport: transport,
    resolveOutboundDestination: async (rawUrl) => {
      const url = parseSafeOutboundHttpsUrl(rawUrl);
      if (!url)
        throw new SafeOutboundError("unsafe_url", "Outbound destination URL is not allowed.");
      return transport.resolve(url.href, new Set([url.hostname]));
    },
    sendOutboundRequest: async (request, signal) => (await transport.read(request, signal)).status,
    readOutboundRequest: (request, signal) => transport.read(request, signal),
  };
}
