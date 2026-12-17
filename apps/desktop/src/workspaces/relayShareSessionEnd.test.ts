import { createServer, type Server } from "node:http";
import type { AutomationHttpWebhookExecutor } from "@dohc/automation-executor/collection-automation-run";
import { afterEach, describe, expect, it } from "vitest";
import { handleRelayUnauthorized } from "../mainChatIpcHandlers";
import { CredentialSessionCache } from "./credentialSessionCache";
import { listIncomingWebhooks } from "./incomingWebhooksRelay";
import {
  createRelayShareResponses,
  SERVER_SESSION_ENDED,
  type RelayShareCredentials,
} from "./relayShareResponses";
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
function signedIn(relayUrl: string, fetchVia: typeof fetch = fetch) {
  // As main keeps it: set when a 401 ends the session, reset by the next sign-in.
  let endedByServer = false;
  const cache = new CredentialSessionCache<RelayShareCredentials>((snapshot) => {
    if (snapshot.credentials !== null) endedByServer = false;
  });
  const credentials = { serverUrl: relayUrl, relayUrl, userId: "owner", token: "expired" };
  cache.set(credentials);
  const relay = createRelayShareResponses({
    fetch: fetchVia,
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

  it("has the incoming webhooks list say the session expired", async () => {
    const relay = await relayAnswering401();
    const session = signedIn(relay.origin);
    await expect(
      listIncomingWebhooks(
        {
          workspaceId: "w",
          credentials: session.credentials,
          credentialGeneration: session.generation,
          serverOrigin: relay.origin,
        },
        { relay: session.relay, currentGeneration: session.currentGeneration, timeoutMs: 5000 },
      ),
    ).rejects.toThrow(SERVER_SESSION_ENDED);
    expect(relay.asked).toEqual(["GET /sync/w/webhooks"]);
  });

  it("has every request it ended at once say so", async () => {
    const relay = await relayAnswering401();
    // Both requests are asked before either answer is read.
    let asked = 0;
    let release!: () => void;
    const bothAsked = new Promise<void>((resolve) => (release = resolve));
    const session = signedIn(relay.origin, async (input, init) => {
      const response = await fetch(input, init);
      if (++asked === 2) release();
      await bothAsked;
      return response;
    });
    const [sent, listed] = await Promise.allSettled([
      sendWebhookThroughRelay(webhookStep, {
        workspaceId: "w",
        session: async () => ({
          credentials: session.credentials,
          credentialGeneration: session.generation,
        }),
        currentGeneration: session.currentGeneration,
        relay: session.relay,
      }),
      listIncomingWebhooks(
        {
          workspaceId: "w",
          credentials: session.credentials,
          credentialGeneration: session.generation,
          serverOrigin: relay.origin,
        },
        { relay: session.relay, currentGeneration: session.currentGeneration, timeoutMs: 5000 },
      ),
    ]);
    expect(relay.asked).toHaveLength(2);
    expect(sent).toEqual({
      status: "fulfilled",
      value: {
        ok: false,
        reason: "Sign in to your server to send webhooks.",
        waitReason: "session",
        beforeSend: true,
      },
    });
    expect(listed).toMatchObject({
      status: "rejected",
      reason: { message: SERVER_SESSION_ENDED },
    });
  });

  it("says the account changed when a 401 comes while another account signs in", async () => {
    const relay = await relayAnswering401();
    // Signing in clears the old session first, then loads the new one.
    const session = signedIn(relay.origin, async (input, init) => {
      session.cache.clear();
      return fetch(input, init);
    });
    const sent = await sendWebhookThroughRelay(webhookStep, {
      workspaceId: "w",
      session: async () => ({
        credentials: session.credentials,
        credentialGeneration: session.generation,
      }),
      currentGeneration: session.currentGeneration,
      relay: session.relay,
    });
    expect(sent).toEqual({
      ok: false,
      reason: "Your account changed while sending this webhook.",
      waitReason: "session",
      beforeSend: true,
    });
  });

  it("still says the account changed when another account signed in meanwhile", async () => {
    const relay = await relayAnswering401();
    const session = signedIn(relay.origin);
    // Another account is signed in by the time the 401 comes, so it ends nothing.
    const other = { ...session.credentials, userId: "other", token: "fresh" };
    const changing = createRelayShareResponses({
      fetch: async (input, init) => {
        session.cache.set(other);
        return fetch(input, init);
      },
      sessionEnded: () => false,
      unauthorized: (requestCredentials) =>
        handleRelayUnauthorized({
          requestCredentials,
          currentCredentials: session.cache.snapshot().credentials,
          clearCachedCredentials: () => session.cache.clear(),
          notifySessionChanging: () => undefined,
          notifyCloudSessionChanged: () => undefined,
          invalidatePersistedSessionIf: async () => undefined,
        }),
    });
    const sent = await sendWebhookThroughRelay(webhookStep, {
      workspaceId: "w",
      session: async () => ({
        credentials: session.credentials,
        credentialGeneration: session.generation,
      }),
      currentGeneration: session.currentGeneration,
      relay: changing,
    });
    expect(session.cache.snapshot().credentials).toEqual(other);
    expect(sent).toMatchObject({
      ok: false,
      reason: "Your account changed while sending this webhook.",
      waitReason: "session",
      // The server refused it unsent, so the run sends it after sign-in.
      beforeSend: true,
    });
    await expect(
      listIncomingWebhooks(
        {
          workspaceId: "w",
          credentials: session.credentials,
          credentialGeneration: session.generation,
          serverOrigin: relay.origin,
        },
        { relay: changing, currentGeneration: session.currentGeneration, timeoutMs: 5000 },
      ),
    ).rejects.toThrow("Your account changed while dohc loaded incoming webhooks.");
  });
});
