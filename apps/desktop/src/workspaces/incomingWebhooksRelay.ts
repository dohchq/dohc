import {
  IncomingWebhookSummary,
  MAX_INCOMING_WEBHOOKS_PER_WORKSPACE,
  type IncomingWebhooksState,
} from "@dohc/workspace-contracts/incoming-webhooks";
import { relayUnreachable } from "../automations/automationHost";
import type { RelayShareCredentials, RelayShareResponses } from "./relayShareResponses";

export function parseIncomingWebhooksList(
  body: unknown,
  serverOrigin: string,
): IncomingWebhooksState {
  if (!body || typeof body !== "object") {
    throw new Error("dohc could not read this workspace's incoming webhooks.");
  }
  const rawWebhooks = (body as { webhooks?: unknown }).webhooks;
  const rawLimit = (body as { limit?: unknown }).limit;
  if (!Array.isArray(rawWebhooks)) {
    throw new Error("dohc could not read this workspace's incoming webhooks.");
  }
  const webhooks = rawWebhooks.map((item) => IncomingWebhookSummary.parse(item));
  const limit =
    typeof rawLimit === "number" && Number.isInteger(rawLimit) && rawLimit >= 1
      ? rawLimit
      : MAX_INCOMING_WEBHOOKS_PER_WORKSPACE;
  return { kind: "ready", serverOrigin, webhooks, limit };
}

export function relayErrorMessage(body: unknown, fallback: string): string {
  return body && typeof (body as { error?: unknown }).error === "string"
    ? (body as { error: string }).error
    : fallback;
}

// A synced workspace's incoming webhooks, as its server lists them.
export async function listIncomingWebhooks(
  connection: {
    workspaceId: string;
    credentials: RelayShareCredentials;
    credentialGeneration: number;
    serverOrigin: string;
  },
  dependencies: { relay: RelayShareResponses; currentGeneration(): number; timeoutMs: number },
): Promise<IncomingWebhooksState> {
  const { credentials, credentialGeneration, serverOrigin } = connection;
  const listed = await dependencies.relay
    .response(credentials, `/sync/${encodeURIComponent(connection.workspaceId)}/webhooks`, {
      method: "GET",
      signal: AbortSignal.timeout(dependencies.timeoutMs),
    })
    .then(async (response) => ({
      response,
      status: response.status,
      body: await response.json().catch(() => undefined),
    }))
    .catch((error: unknown) => {
      if (relayUnreachable(error)) return null;
      throw error;
    });
  if (listed === null) {
    return {
      kind: "unavailable",
      message: "dohc could not reach your server to load incoming webhooks.",
    };
  }
  dependencies.relay.throwIfEnded(listed.response);
  if (dependencies.currentGeneration() !== credentialGeneration) {
    throw new Error("Your account changed while dohc loaded incoming webhooks.");
  }
  if (listed.status === 503) {
    return {
      kind: "unavailable",
      message: relayErrorMessage(
        listed.body,
        "This server is not configured for incoming webhooks.",
      ),
    };
  }
  if (listed.status !== 200) {
    throw new Error(
      relayErrorMessage(listed.body, "dohc could not load this workspace's incoming webhooks."),
    );
  }
  return parseIncomingWebhooksList(listed.body, serverOrigin);
}
