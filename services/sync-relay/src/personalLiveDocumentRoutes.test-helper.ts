import { seedHostWorkspace } from "./serviceHostReplication.test-helper";
import { createHash } from "node:crypto";
import { expect, vi } from "vitest";
import type {
  ConsentCredentials,
  CredentialFence,
  CredentialFenceChange,
  CredentialFenceListener,
} from "@dohc/workspace-auth/credentialFence";
import { agentAccessCheck } from "./linkAuthority";
import {
  binding,
  fixture as ticketFixture,
  retainServiceActivation,
  scope,
} from "./liveTickets.test-helper";
import {
  createPersonalLiveDocumentRoute,
  PERSONAL_LIVE_DOCUMENT_PATH,
} from "./personalLiveDocumentRoutes";
import type { RelayStore, StorageContext } from "./storage/context";
import type { PersonalAgents } from "./personalAgents";
import type { ServiceHistoryHeld, ServiceHostedHold } from "./serviceHostedReplication";
import { createLiveJournalHistoryAuthority } from "./storage/liveJournalHistory";
import {
  LINK_KEY,
  RELAY_EXCHANGE_KEY,
  resolveTestAccountSession,
  SHARE_WEB_ORIGIN,
  testHandler,
} from "./testing";
import type { KnownRefusalWord } from "./serverLogWords";

const namespace = "personal-live-route-test";
const hostId = "self-host-personal-live-route-test";
const RESOURCE = `${SHARE_WEB_ORIGIN}/mcp/agent/w/${scope.workspaceId}`;

export class Fence implements CredentialFence {
  down = false;
  listener: CredentialFenceListener | undefined;
  async readEpoch(): Promise<number> {
    if (this.down) throw new Error("The database is unreachable.");
    return 0;
  }
  async readConsentCredentials(): Promise<ConsentCredentials | null> {
    return null;
  }
  async changedSince(): Promise<CredentialFenceChange[]> {
    if (this.down) throw new Error("The database is unreachable.");
    return [];
  }
  listen(listener: CredentialFenceListener): { close(): Promise<void> } {
    this.listener = listener;
    return {
      close: async () => {
        this.listener = undefined;
      },
    };
  }
}

/** Let the fence listener catch up before the test registers work. */
export async function startPersonalAgentListener(
  listener: CredentialFenceListener,
  agents: PersonalAgents,
) {
  listener.onUp();
  await vi.waitFor(() => {
    const unregister = agents.register({
      agentId: "probe",
      ownerUserId: "probe",
      connectionId: "probe",
      fenceEpoch: 0,
      workspaceIds: [],
      kind: "wait",
      terminate: () => {},
    });
    unregister();
  });
}

export const TOKEN_EXPIRES_AT_MS = 4_000_000_000_000;

export function seedPersonalAgent(
  context: RelayStore,
  name: string,
  level: "view" | "comment" | "edit" = "edit",
  ownerUserId = "owner-1",
) {
  const agentId = `p-${[...createHash("sha256").update(name).digest()]
    .slice(0, 26)
    .map((byte) => "abcdefghijklmnopqrstuvwxyz234567"[byte % 32])
    .join("")}`;
  context.tx(() => {
    context.db
      .prepare(
        "INSERT INTO sync_relay_personal_agents(agent_id,owner_user_id,name,hue,status,epoch,created_at_ms) VALUES (?,?,?,'olive','active',1,0)",
      )
      .run(agentId, ownerUserId, name);
    context.db
      .prepare(
        "INSERT INTO sync_relay_personal_agent_reach(agent_id,workspace_id,level,start_seq) VALUES (?,?,?,0)",
      )
      .run(agentId, scope.workspaceId, level);
  });
  const connection = (suffix: string) => {
    const connectionId = `connection-${name}${suffix}`;
    const token = createHash("sha256").update(`token-${name}${suffix}`).digest("base64url");
    const check = agentAccessCheck(token, RESOURCE, LINK_KEY)!;
    context.tx(() => {
      context.db
        .prepare(`INSERT INTO sync_relay_personal_agent_connections(connection_id,agent_id,owner_user_id,client_id,resource_hash,agent_epoch,
          fence_epoch,connected_at_ms) VALUES (?,?,?,'client',?,1,0,0)`)
        .run(connectionId, agentId, ownerUserId, check.resourceHash);
      context.db
        .prepare(
          "INSERT INTO sync_relay_personal_agent_tokens(token_hash,connection_id,kind,issued_at_ms,expires_at_ms) VALUES (?,?,'access',0,?)",
        )
        .run(check.accessTokenHash, connectionId, TOKEN_EXPIRES_AT_MS);
    });
    return {
      agentId,
      connectionId,
      headers: { authorization: `DohcAgent ${token}`, "x-dohc-agent-resource": RESOURCE },
    };
  };
  return { ...connection(""), another: () => connection("-2") };
}

export type PersonalRouteFixtureOptions = {
  live?: false;
};

/**
 * The fixture's owner workspace with its rich document at docs/a.md, an
 * owner Edit share on docs, and a self-hosted relay whose fence listener is up.
 */
export async function personalRouteFixture(
  defer: (close: () => Promise<void> | void) => void,
  options: PersonalRouteFixtureOptions = {},
) {
  const f = await ticketFixture();
  defer(f.close);
  seedHostWorkspace(f);
  const control = f.storage.getLiveHostControl()!;
  vi.spyOn(f.storage, "getLiveHostControl").mockReturnValue({
    ...control,
    configuredMode: "service",
    configuredHostId: hostId,
  });
  const host = {
    ready: vi.fn(() => false),
    unavailable: false,
    blocked: () => undefined,
    holdReason: vi.fn(
      (_document: { objectId: string }): ServiceHostedHold["reason"] | undefined => undefined,
    ),
    failing: vi.fn(
      (_document: { objectId: string }): { word: KnownRefusalWord; since: number } | undefined =>
        undefined,
    ),
    diverged: vi.fn(
      (_row: { workspaceId: string; replicationEpoch: string; streamIdentity: string }) => false,
    ),
    historyHeld: vi.fn(
      (_document: { objectId: string }): ServiceHistoryHeld | undefined => undefined,
    ),
  };
  const history = createLiveJournalHistoryAuthority({ namespace, reconciled: true });
  const fence = new Fence();
  const h = testHandler(f.storage, {
    credentialFence: fence,
    relayExchangeKey: RELAY_EXCHANGE_KEY,
    resolvePhoneCapableAccountSession: resolveTestAccountSession,
  });
  defer(() => h.dispose());
  await startPersonalAgentListener(fence.listener!, h.personalAgents);
  const route = createPersonalLiveDocumentRoute({
    storage: f.storage,
    linkAuthority: h.linkAuthority,
    personalAgents: h.personalAgents,
    limiter: h.personalLimiter,
    nowMs: () => 2_000,
    ...(options.live === false ? {} : { live: { host, history, hostId } }),
  });
  // Opens still held when a test ends leave with their clients.
  const clients: AbortController[] = [];
  defer(() => {
    for (const client of clients) client.abort();
  });

  /**
   * A personal agent of the workspace's owner, or of `ownerUserId`, signed in
   * with the workspace in reach at `level`, as its sign-in commits it.
   */
  function agent(
    name: string,
    level: "view" | "comment" | "edit" = "edit",
    ownerUserId = "owner-1",
  ) {
    const { agentId, headers } = seedPersonalAgent(
      f.storage as StorageContext,
      name,
      level,
      ownerUserId,
    );
    /** What share-web forwards for the agent's open. */
    const open = () => {
      const client = new AbortController();
      clients.push(client);
      return route(
        new Request(`https://relay.test${PERSONAL_LIVE_DOCUMENT_PATH}`, {
          method: "POST",
          signal: client.signal,
          headers: {
            ...headers,
            "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
            "content-type": "application/json",
          },
          body: JSON.stringify({ workspaceId: scope.workspaceId, path: binding.currentPath }),
        }),
      );
    };
    return { agentId, open };
  }

  return {
    ...f,
    host,
    route,
    h,
    agent,
    read: () => f.storage.readServiceHostEnrollment(scope.workspaceId, binding.currentPath),
    /** The host completed the document's activation and holds it. */
    ready() {
      retainServiceActivation(f.raw, namespace, true);
      host.ready.mockReturnValue(true);
    },
    /** The open's waiters and the documents they wait on, once they are held. */
    holding: (waiters: number, documents: number) =>
      vi.waitFor(() => expect(route.held()).toEqual({ waiters, documents })),
    /** The fixture's only Edit grant ends, so no share covers docs/a.md. */
    revoke: () =>
      expect(
        f.storage.revokeShareGrant({
          shareId: scope.shareId,
          grantId: scope.grantId,
          revokedAtMs: 15,
        }).ok,
      ).toBe(true),
    /** Another current rich document in the workspace, with no live history. */
    seed(path: string, objectId: string) {
      f.raw
        .prepare("INSERT OR REPLACE INTO sync_relay_current_files VALUES (?,'main',?,?,'text',1)")
        .run(scope.workspaceId, path, "b".repeat(64));
      f.raw
        .prepare(`INSERT INTO sync_relay_object_moments(workspace_id,object_id,relay_seq,moment_id,version_id,path,blob_sha256,content_kind,byte_length,recorded_at_ms)
        VALUES (?,?,1,?,'main',?,?,'text',1,1)`)
        .run(scope.workspaceId, objectId, `moment-${objectId}`, path, "b".repeat(64));
    },
  };
}
