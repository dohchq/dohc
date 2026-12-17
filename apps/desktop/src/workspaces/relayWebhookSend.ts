import type { AutomationHttpWebhookExecutor } from "@dohc/automation-executor/collection-automation-run";
import { readBoundedJson } from "@dohc/service-http";
import { MAX_HTTP_RESPONSE_BYTES } from "@dohc/workspace-contracts/automations";
import { OutboundWebhookDispatchResponse } from "@dohc/workspace-contracts/http-step-approvals";
import { relayUnreachable } from "../automations/automationHost";
import type { RelayShareCredentials, RelayShareResponses } from "./relayShareResponses";

type WebhookInput = Parameters<AutomationHttpWebhookExecutor["execute"]>[0];
type WebhookResult = Awaited<ReturnType<AutomationHttpWebhookExecutor["execute"]>>;

// A synced workspace's webhook step, which its server sends.
export async function sendWebhookThroughRelay(
  input: WebhookInput,
  dependencies: {
    workspaceId: string;
    // The session for the workspace, and its generation when read. Rejects when signed out.
    session(): Promise<{ credentials: RelayShareCredentials; credentialGeneration: number }>;
    currentGeneration(): number;
    relay: RelayShareResponses;
  },
): Promise<WebhookResult> {
  const { relay } = dependencies;
  // Refused before sending, so the saved step is sent when the run resumes after sign-in.
  const signIn: WebhookResult = {
    ok: false,
    reason: "Sign in to your server to send webhooks.",
    waitReason: "session",
    beforeSend: true,
  };
  let credentials: RelayShareCredentials;
  let credentialGeneration: number;
  try {
    ({ credentials, credentialGeneration } = await dependencies.session());
  } catch {
    return signIn;
  }
  if (dependencies.currentGeneration() !== credentialGeneration) {
    return {
      ok: false,
      reason: "Your account changed while sending this webhook.",
      waitReason: "session",
      beforeSend: true,
    };
  }
  let response: Response;
  try {
    response = await relay.response(
      credentials,
      `/sync/${encodeURIComponent(dependencies.workspaceId)}/webhooks/outbound-dispatch`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          collectionId: input.collectionId,
          collectionPath: input.collectionPath,
          automationId: input.automation.id,
          stepOrdinal: input.effect.stepOrdinal,
          approvalDigest: input.approvalDigest,
          deliveryId: input.effect.deliveryId,
          chainDepth: input.depth,
          evaluatedSafeHeaders: input.effect.headers.map((header) => ({
            name: header.name,
            value: header.value,
          })),
          evaluatedBody: input.effect.body,
          defaultContentType: input.effect.defaultContentType,
        }),
        signal: input.signal,
      },
    );
  } catch (error) {
    if (relayUnreachable(error)) {
      return {
        ok: false,
        reason: "dohc could not reach your server to send this webhook.",
      };
    }
    return { ok: false, reason: "Webhook request failed or timed out." };
  }
  // The server ended this session before sending, which also moved the generation on.
  if (relay.endedSession(response)) return signIn;
  if (dependencies.currentGeneration() !== credentialGeneration) {
    return {
      ok: false,
      reason: "Your account changed while sending this webhook.",
      waitReason: "session",
      // The server checks the session before it sends anything.
      ...(response.status === 401 ? { beforeSend: true } : {}),
    };
  }
  if (response.status === 401) return signIn;
  const rawBody: unknown = await readBoundedJson(
    response,
    MAX_HTTP_RESPONSE_BYTES + 16 * 1024,
    input.signal,
  ).catch(() => undefined);
  const parsed = OutboundWebhookDispatchResponse.safeParse(rawBody);
  if (parsed.success) {
    if (parsed.data.ok) {
      const { status, response: fetched } = parsed.data;
      return fetched === undefined ? { ok: true, status } : { ok: true, status, response: fetched };
    }
    return {
      ok: false,
      ...(parsed.data.status !== undefined ? { status: parsed.data.status } : {}),
      reason: parsed.data.reason,
      ...(parsed.data.beforeSend ? { beforeSend: true } : {}),
      ...(parsed.data.error === "approval_required" || parsed.data.error === "reach_stopped"
        ? { waitReason: "held" as const }
        : {}),
    };
  }
  return {
    ok: false,
    reason: `Your server refused this webhook request (HTTP ${response.status}).`,
  };
}
