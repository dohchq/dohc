import { afterEach, expect, it, vi } from "vitest";
import { createLinkLiveHttp } from "./linkLiveHttp";
import type { AwakeLiveState } from "./liveAwakeState";
import { linkRefusalBody } from "@dohc/security-contract/link-refusal";
import type { SessionHostBlock } from "./linkRefusal";
import { createLiveTickets } from "./liveTickets";
import { hashLinkBearer, hashLinkProfileSecret } from "./linkSecurity";
import {
  audience,
  binding,
  fixture as ticketFixture,
  holderLinkAuthority,
  key,
  report,
  scope,
  seedLinkAgent,
} from "./liveTickets.test-helper";
import { AGENT_ACCESS_TOKEN_TTL_MS } from "./storage/agentConnections";

const bearer = Buffer.alloc(32, 1).toString("base64url"),
  profile = Buffer.alloc(32, 2).toString("base64url");
const exchangeKey = "private-link-metadata-exchange-at-least-32",
  discriminator = "abcdefghijkl";
const limits = {
  maxConnections: 8,
  maxConnectionsPerWorkspace: 96,
  reservedOwnerConnections: 0,
  maxConnectionsPerSession: 2,
  maxConnectionsPerPrincipal: 3,
  maxConnectionsPerGrant: 4,
  maxBufferedBytes: 134217728,
  maxBufferedBytesPerPrincipal: 50331648,
  maxBufferedBytesPerShare: 67108864,
  maxBufferedBytesPerWorkspace: 134217728,
  maxPendingRequests: 4,
  maxRequestBytes: 4096,
  maxResponseBytes: 4096,
  maxPendingBytes: 4096,
  maxFragments: 8,
  maxBufferedChunks: 16,
  upgradeTimeoutMs: 1000,
  idleTimeoutMs: 5000,
  drainTimeoutMs: 100,
};
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0)) await close();
});
async function fixture(
  sessionHostBlocked?: (document: {
    workspaceId: string;
    objectId: string;
  }) => SessionHostBlock | undefined,
  state?: Pick<Parameters<typeof createLinkLiveHttp>[0], "readAwakeState" | "nowMs" | "liveNote">,
) {
  const f = await ticketFixture();
  cleanups.push(f.close);
  vi.spyOn(Date, "now").mockReturnValue(1000);
  // Synthetic private authority fixture. Public Edit creation/exchange remains closed.
  f.raw.exec("UPDATE sync_relay_share_grants SET principal_kind='link', principal_user_id=NULL");
  expect(
    f.storage.mintLinkSession({
      session: {
        sessionId: "link-session",
        capabilityHash: hashLinkBearer(bearer, key),
        grantId: scope.grantId,
        generation: 4,
        mintedAtMs: 999,
        expiresAtMs: 61_000,
      },
    }),
  ).toBe(true);
  const context = {
    kind: "link" as const,
    workspaceId: scope.workspaceId,
    shareId: scope.shareId,
    grantId: scope.grantId,
    sessionId: "link-session",
    capabilityHash: hashLinkBearer(bearer, key),
    profileTokenHash: hashLinkProfileSecret(profile, key),
  };
  const tickets = createLiveTickets({
    storage: f.storage,
    audience,
    key,
    hostReports: { currentBinding: async () => report },
  });
  const linkAuthority = holderLinkAuthority(f.storage, key, exchangeKey);
  const handle = createLinkLiveHttp({
    publicEditRelease: { version: 1 },
    storage: f.storage,
    linkKey: key,
    hosts: new Set(["relay.test"]),
    publicOrigin: audience,
    exchangeKey,
    limits: state ? { ...limits, maxPendingRequests: 16 } : limits,
    sessionHostBlocked,
    linkAuthority,
    ...(state ? { ...state, frames } : {}),
  });
  return { ...f, context, tickets, handle };
}
const frames = {
  maxFrameBytes: 64 * 1024,
  maxStateVectorBytes: 128 * 1024,
  maxUpdateBytes: 2 * 1024 * 1024,
  maxSyncBytes: 4 * 1024 * 1024,
};
function request(
  body: unknown = { discriminator, path: binding.currentPath },
  path = "/sync/live/link-document",
  headers: Record<string, string> = {},
) {
  return new Request(`https://relay.test${path}`, {
    method: "POST",
    body: JSON.stringify(body),
    headers: {
      host: "relay.test",
      origin: audience,
      "content-type": "application/json",
      "x-dohc-relay-exchange-key": exchangeKey,
      authorization: `LinkCapability ${bearer}`,
      "x-dohc-link-profile-secret": profile,
      ...headers,
    },
  });
}
function agentRequest(
  agent: ReturnType<typeof seedLinkAgent>,
  body: unknown = { discriminator, path: binding.currentPath },
  path = "/sync/live/link-document",
  headers: Record<string, string> = {},
) {
  return new Request(`https://relay.test${path}`, {
    method: "POST",
    body: JSON.stringify(body),
    headers: {
      host: "relay.test",
      origin: audience,
      "content-type": "application/json",
      "x-dohc-relay-exchange-key": exchangeKey,
      ...agent.headers,
      ...headers,
    },
  });
}
it("finds a document for a connected agent, and never opens a browser gateway session for one", async () => {
  const f = await fixture(),
    handle = f.handle;
  const agent = seedLinkAgent(f.raw, {
    connectionId: "agent-connection",
    workspaceId: scope.workspaceId,
    shareId: scope.shareId,
    grantId: scope.grantId,
    generation: 4,
    expiresAtMs: 1000 + AGENT_ACCESS_TOKEN_TTL_MS,
  });
  expect(await (await handle(agentRequest(agent))).json()).toEqual({ objectId: binding.objectId });
  expect(await (await handle(request())).json()).toEqual({ objectId: binding.objectId });
  for (const authorization of [`Bearer ${bearer}`, `DohcAgent ${bearer}`])
    expect((await handle(request(undefined, undefined, { authorization }))).status).toBe(404);
  const refused: Record<string, string>[] = [
    { "x-dohc-agent-resource": `${audience}/mcp/s/elsewhere` },
    { "x-dohc-link-profile-secret": profile },
    { cookie: "account=reader" },
  ];
  for (const headers of refused)
    expect((await handle(agentRequest(agent, undefined, undefined, headers))).status).toBe(404);
  expect(
    (await handle(agentRequest(agent, { discriminator }, "/sync/live/link-session"))).status,
  ).toBe(404);
  vi.mocked(Date.now).mockReturnValue(agent.expiresAtMs);
  expect((await handle(agentRequest(agent))).status).toBe(404);
});

it("derives gateway authority only after ticket enrollment and refuses a different profile", async () => {
  const f = await fixture();
  const resolve = () => f.handle(request({ discriminator }, "/sync/live/link-session"));
  expect((await resolve()).status).toBe(404);
  expect(await f.tickets.mint({ objectId: binding.objectId }, f.context)).not.toBeNull();
  const value = await (await resolve()).json();
  expect(value).toEqual({
    kind: "link",
    workspaceId: scope.workspaceId,
    shareId: scope.shareId,
    grantId: scope.grantId,
    sessionId: "link-session",
    principalId: f.storage.getLinkPrincipalForGrantProfile(
      scope.grantId,
      f.context.profileTokenHash,
    )!.principalId,
  });
  const other = Buffer.alloc(32, 3).toString("base64url");
  expect(
    (
      await f.handle(
        request({ discriminator }, "/sync/live/link-session", {
          "x-dohc-link-profile-secret": other,
        }),
      )
    ).status,
  ).toBe(404);
  for (const secret of [bearer, profile, f.context.capabilityHash, f.context.profileTokenHash])
    expect(JSON.stringify(value)).not.toContain(secret);
});
it.each([
  { origin: "https://foreign.test" },
  { "x-dohc-relay-exchange-key": "wrong" },
  { "x-dohc-link-profile-secret": "" },
] as Record<string, string>[])(
  "refuses missing or mismatched private authority %j",
  async (headers) => {
    const f = await fixture();
    expect((await f.handle(request(undefined, undefined, headers))).status).toBe(404);
  },
);

it.each(["revoked", "expired"])("refuses current authority after %s transition", async (mode) => {
  const f = await fixture();
  if (mode === "revoked")
    f.storage.revokeShareGrant({
      shareId: scope.shareId,
      grantId: scope.grantId,
      revokedAtMs: 1000,
    });
  if (mode === "expired") vi.mocked(Date.now).mockReturnValue(61_000);
  if (mode === "pinned")
    f.raw
      .prepare("UPDATE sync_relay_shares SET selector_json=?")
      .run(JSON.stringify({ paths: ["docs"], versionId: "side" }));
  const response = await f.handle(request());
  expect(response.status).toBe(404);
  expect(await response.text()).toBe('{"ok":false,"error":"not found"}');
});

// A link reader's page asks for a note's state before it opens a socket, so it can show the note at once.
const stateRequest = (body?: unknown, headers?: Record<string, string>) =>
  request(body, "/sync/live/link-document-state", headers);
// What a host that holds the note awake answers: the state at journal cursor 5, from the host the relay names now.
async function awakeFixture(
  sessionHostBlocked?: Parameters<typeof fixture>[0],
  read?: (answer: AwakeLiveState) => Promise<AwakeLiveState | undefined>,
) {
  let now = 0;
  const reads: unknown[] = [];
  let answer!: AwakeLiveState;
  const f = await fixture(sessionHostBlocked, {
    nowMs: () => now,
    readAwakeState: async (value) => {
      reads.push(value);
      return read ? read(answer) : answer;
    },
  });
  const current = f.storage.resolveLiveObjectHostBinding(f.context, binding.objectId);
  if (current.kind !== "current") throw new Error("Missing live binding.");
  answer = {
    binding: current.binding,
    coordinate: current.host,
    hostVector: Buffer.from([1, 2]),
    missingStateUpdate: Buffer.from([3, 4, 5]),
    appliedThroughJournalCursor: 5,
  };
  return {
    ...f,
    current,
    reads,
    advance(ms: number) {
      now += ms;
    },
  };
}

// Proves: a state read from a host that is no longer the note's current one, of a binding the note no longer has, or
// larger than the route sends, gives no state.
it("gives no state read from another host, under another binding, or larger than the route sends", async () => {
  for (const changed of [
    (answer: AwakeLiveState) => ({
      ...answer,
      coordinate: { ...answer.coordinate, connectionId: "earlier" },
    }),
    (answer: AwakeLiveState) => ({
      ...answer,
      binding: { ...answer.binding, restoreFenceGeneration: 8 },
    }),
    // The host reads under the socket's own bound, so a state past the route's limit still arrives, and is dropped.
    (answer: AwakeLiveState) => ({ ...answer, missingStateUpdate: Buffer.alloc(1024 * 1024 - 1) }),
  ]) {
    const f = await awakeFixture(undefined, async (answer) => changed(answer));
    expect((await f.handle(stateRequest())).status).toBe(204);
  }
});

// Proves: the state route refuses what a ticket would. A full link refuses a new reader, and a note its session host
// stopped is unavailable, and neither reaches the host.
it("refuses a full link and a stopped note before it reads a state", async () => {
  const full = await awakeFixture();
  // The storage context holds its limits here; the public storage type does not show them.
  (
    full.storage as unknown as { options: { linkDiscussionPrincipalLimit: number } }
  ).options.linkDiscussionPrincipalLimit = 0;
  const refusal = await full.handle(stateRequest());
  expect([refusal.status, await refusal.json()]).toEqual([403, linkRefusalBody("link_full")]);
  // The note's own route, which opens nothing, still finds it.
  expect(await (await full.handle(request())).json()).toEqual({ objectId: binding.objectId });
  expect(full.reads).toEqual([]);
  const stopped = await awakeFixture(() => "stopped");
  const unavailable = await stopped.handle(stateRequest());
  expect([unavailable.status, await unavailable.json()]).toEqual([
    503,
    linkRefusalBody("link_live_unavailable"),
  ]);
  expect(stopped.reads).toEqual([]);
});

it("a link answers not found for a page in a list folder, as for a missing page", async () => {
  const canvas = "canvas-11111111-2222-4333-8444-555555555555";
  const listed = `${canvas}/notes/a.md`;
  // With and without a note to wake: a page with no current live document answers before its binding is checked.
  for (const state of [undefined, { liveNote: () => "starting" as const }]) {
    const f = await fixture(undefined, state);
    f.raw.exec(`UPDATE sync_relay_object_moments SET path='${listed}';
      DELETE FROM sync_relay_live_documents;
      UPDATE sync_relay_shares SET selector_json='{"paths":["${canvas}"],"versionId":null}';`);
    f.raw
      .prepare(`INSERT INTO sync_relay_canvas_list_folders(workspace_id,folder) VALUES(?,?)`)
      .run(scope.workspaceId, `${canvas}/notes`);
    const answer = async (path: string, route: string) => {
      const response = await f.handle(request({ discriminator, path }, route));
      return { status: response.status, body: await response.text() };
    };
    for (const access of ["edit", "comment", "view"]) {
      f.raw.exec(`UPDATE sync_relay_share_grants SET access='${access}'`);
      for (const route of ["/sync/live/link-document", "/sync/live/link-document-state"]) {
        const missing = await answer(`${canvas}/notes/missing.md`, route);
        expect(missing.status, `${access} ${route}`).toBe(404);
        expect(await answer(listed, route), `${access} ${route}`).toEqual(missing);
      }
    }
  }
});
