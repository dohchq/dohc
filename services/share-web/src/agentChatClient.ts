import { readBoundedJson } from "@dohc/service-http";
import { asRecord } from "@dohc/workspace-core/records";

// An agent connection's chat on its Group link, through the relay's internal
// agent chat routes (OAuth) or the link chat route (direct bearer-secret link).
// The relay derives the author and every check from the credential, so nothing
// here names an author.
export interface AgentChatClient {
  post(
    input: { body: string; idempotencyKey: string; threadId?: string; channelWireId?: string },
    signal: AbortSignal,
  ): Promise<Response>;
  /** Holds at most `timeoutMs`; the relay never holds longer than its own bound. */
  wait(
    input: { cursor?: number; threadId?: string; timeoutMs: number },
    signal: AbortSignal,
  ): Promise<Response>;
}

const MAX_CHAT_POST_RESPONSE_BYTES = 1024 * 1024;

export const DIRECT_LINK_WAIT_REFUSAL = Object.freeze({
  ok: false as const,
  code: "oauth_required" as const,
  error:
    "Waiting for mentions requires an OAuth agent sign-in so dohc can assign a persistent handle. " +
    "Use dohc_read_group with since to poll over a direct share link, or sign in via OAuth.",
});

export function createAgentChatClient(options: {
  relayUrl: string;
  exchangeKey: string;
  accessToken: string;
  /** The MCP address the agent called, `<origin>/mcp/s/<secret>`. */
  resource: string;
  fetchRelay(request: Request): Promise<Response>;
}): AgentChatClient {
  const call = (action: "post" | "wait", body: Record<string, unknown>, signal: AbortSignal) =>
    options.fetchRelay(
      new Request(new URL(`/sync/link/agent-chat/${action}`, options.relayUrl), {
        method: "POST",
        signal,
        redirect: "error",
        headers: {
          "content-type": "application/json",
          "x-dohc-relay-exchange-key": options.exchangeKey,
        },
        body: JSON.stringify({
          accessToken: options.accessToken,
          resource: options.resource,
          ...body,
        }),
      }),
    );
  return {
    post: ({ channelWireId: _channelWireId, ...input }, signal) => call("post", input, signal),
    wait: (input, signal) => call("wait", input, signal),
  };
}

/**
 * Direct share-link MCP chat through the link's capability and session profile.
 * Each MCP session holds its own random profile secret so separate link callers
 * remain distinct link principals.
 */
export function createDirectLinkChatClient(options: {
  relayUrl: string;
  capabilityToken: () => string;
  profileSecret: string;
  fetchRelay(request: Request): Promise<Response>;
}): AgentChatClient {
  return {
    async post(input, signal) {
      if (!input.channelWireId) {
        return Response.json({ ok: false, error: "not found" }, { status: 404 });
      }
      const response = await options.fetchRelay(
        new Request(new URL("/sync/link/chat/messages", options.relayUrl), {
          method: "POST",
          signal,
          redirect: "error",
          headers: {
            "content-type": "application/json",
            authorization: `LinkCapability ${options.capabilityToken()}`,
            "x-dohc-link-profile-secret": options.profileSecret,
          },
          body: JSON.stringify({
            channelWireId: input.channelWireId,
            body: input.body,
            idempotencyKey: input.idempotencyKey,
            ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
          }),
        }),
      );
      if (!response.ok) return response;
      const payload = asRecord(
        await readBoundedJson(response, MAX_CHAT_POST_RESPONSE_BYTES, signal).catch(() => null),
      );
      if (!payload || !("message" in payload)) {
        await response.body?.cancel().catch(() => undefined);
        return new Response(null, { status: 503 });
      }
      return Response.json({ ok: true, message: payload.message });
    },
    async wait() {
      return Response.json(DIRECT_LINK_WAIT_REFUSAL, { status: 403 });
    },
  };
}
