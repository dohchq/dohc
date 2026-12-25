import { createServer, type Server } from "node:http";
import type { AutomationHttpWebhookExecutor } from "@dohc/automation-executor/collection-automation-run";
import { listRosterGrants, rosterResponse } from "@dohc/automation-executor/roster-listing";
import { afterEach, describe, expect, it } from "vitest";
import { handleRelayUnauthorized } from "../mainChatIpcHandlers";
import { CredentialSessionCache } from "./credentialSessionCache";
import { createRelayShareResponses, type RelayShareCredentials } from "./relayShareResponses";
import { sendWebhookThroughRelay } from "./relayWebhookSend";

// A relay that answers every request with 401, as one does once the server
// ended the session, and records what it was asked.
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
  );
});
async function relayAnswering401() {
  const asked: string[] = [];
  const server = createServer((request, response) => {
    asked.push(`${request.method} ${request.url}`);
    response.writeHead(401, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: false, error: "unauthorized" }));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing relay address");
  return { origin: `http://127.0.0.1:${address.port}`, asked };
}

// The signed-in session as main keeps it: a 401 for the current session
// clears it at once, which moves the generation on.
function signedIn(relayUrl: string) {
  // As main keeps it: set when a 401 ends the session, reset by the next sign-in.
  let endedByServer = false;
  const cache = new CredentialSessionCache<RelayShareCredentials>((snapshot) => {
    if (snapshot.credentials !== null) endedByServer = false;
  });
  const credentials = { serverUrl: relayUrl, relayUrl, userId: "owner", token: "expired" };
  cache.set(credentials);
  const relay = createRelayShareResponses({
    fetch,
    sessionEnded: () => endedByServer,
    unauthorized: (requestCredentials) =>
      handleRelayUnauthorized({
        requestCredentials,
        currentCredentials: cache.snapshot().credentials,
        clearCachedCredentials: () => {
          cache.clear();
          endedByServer = true;
        },
        notifySessionChanging: () => undefined,
        notifyCloudSessionChanged: () => undefined,
        invalidatePersistedSessionIf: async () => undefined,
      }),
  });
  const generation = cache.snapshot().generation;
  return {
    cache,
    credentials,
    generation,
    relay,
    currentGeneration: () => cache.snapshot().generation,
  };
}

const webhookStep = {
  collectionId: "c",
  collectionPath: "Orders",
  automation: { id: "a" },
  approvalDigest: "d",
  effect: {
    kind: "http",
    stepOrdinal: 0,
    deliveryId: "delivery-1",
    headers: [],
    body: null,
    defaultContentType: null,
  },
  depth: 0,
  signal: new AbortController().signal,
} as unknown as Parameters<AutomationHttpWebhookExecutor["execute"]>[0];

describe("a relay that ended the session", () => {
  it("ends the session once when a share listing's links and folders both get a 401", async () => {
    const relay = await relayAnswering401();
    const session = signedIn(relay.origin);
    const sent: Promise<unknown>[] = [];
    const answer = await listRosterGrants("w", (path) => {
      if (path.startsWith("/sync/shares?"))
        return Promise.resolve({
          status: 200,
          body: { granterUserId: "u-owner", granterEmail: "owner@dohc.test", granted: [] },
        });
      const response = session.relay
        .response(session.credentials, path, { method: "GET" })
        .then(rosterResponse);
      sent.push(response);
      return response;
    });
    expect(answer).toEqual({
      kind: "unanswered",
      next: "Sign in again, then try again.",
      partial: true,
    });
    await Promise.all(sent);
    expect(relay.asked).toHaveLength(2);
    expect(session.cache.snapshot().credentials).toBeNull();
    // The generation moves on each time the session is cleared.
    expect(session.currentGeneration()).toBe(session.generation + 1);
  });

  it("has a webhook step say to sign in, refused before it was sent", async () => {
    const relay = await relayAnswering401();
    const session = signedIn(relay.origin);
    const sent = await sendWebhookThroughRelay(webhookStep, {
      workspaceId: "w",
      session: async () => ({
        credentials: session.credentials,
        credentialGeneration: session.generation,
      }),
      currentGeneration: session.currentGeneration,
      relay: session.relay,
    });
    expect(relay.asked).toEqual(["POST /sync/w/webhooks/outbound-dispatch"]);
    expect(session.cache.snapshot().credentials).toBeNull();
    // Refused before it was sent: the run sends this step once someone signs in.
    expect(sent).toEqual({
      ok: false,
      reason: "Sign in to your server to send webhooks.",
      waitReason: "session",
      beforeSend: true,
    });
  });
});
