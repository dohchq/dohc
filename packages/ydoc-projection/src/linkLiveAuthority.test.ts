import { afterEach, expect, it, vi } from "vitest";
import { registered, cleanupLiveDeliveryFixtures } from "./liveCommittedDeliveryTestSupport.js";
import { createLiveTickets } from "../../../services/sync-relay/src/liveTickets.js";
import { liveBrowserActor } from "../../../services/sync-relay/src/liveBrowserContext.js";
import { createLinkLiveBrowserResolver } from "../../../services/sync-relay/src/linkLiveBrowserAuth.js";
import {
  hashLinkBearer,
  hashLinkProfileSecret,
} from "../../../services/sync-relay/src/linkSecurity.js";
import { createLiveJournalHistoryAuthority } from "../../../services/sync-relay/src/storage/liveJournalHistory.js";

const audience = "https://share.example.test",
  key = "k".repeat(32);
const bearer = Buffer.alloc(32, 3).toString("base64url"),
  profile = Buffer.alloc(32, 7).toString("base64url");
const close: Array<() => void> = [];
afterEach(() => {
  for (const fn of close.splice(0).reverse()) fn();
  vi.restoreAllMocks();
  cleanupLiveDeliveryFixtures();
});

function setup() {
  vi.spyOn(Date, "now").mockReturnValue(1000);
  const f = registered({
    liveTickets: {
      retainedTicketsPerPrincipalGrant: 2,
      expiredTicketCleanupBatchSize: 1,
      now: () => 1000,
    },
  });
  close.push(f.close);
  f.storage.createLiveCommittedDeliveryStore(
    createLiveJournalHistoryAuthority({ namespace: "link-history", reconciled: true }),
  );
  f.raw.exec(
    "UPDATE sync_relay_share_grants SET principal_kind='link', principal_user_id=NULL WHERE grant_id='grant'",
  );
  const scope = {
    kind: "link" as const,
    workspaceId: "workspace",
    shareId: "share",
    grantId: "grant",
    sessionId: "link-session",
    capabilityHash: hashLinkBearer(bearer, key),
    profileTokenHash: hashLinkProfileSecret(profile, key),
  };
  expect(
    f.storage.mintLinkSession({
      session: {
        sessionId: scope.sessionId,
        capabilityHash: scope.capabilityHash,
        grantId: scope.grantId,
        generation: 4,
        mintedAtMs: 999,
        expiresAtMs: 61_000,
      },
    }),
  ).toBe(true);
  const report = async () => {
    const current = f.storage.resolveLiveObjectHostBinding(
      scope,
      f.input.evidence.document.objectId,
    );
    return current.kind === "current"
      ? { connection: current.host, binding: current.binding }
      : null;
  };
  const hostReports = { currentBinding: vi.fn(report) };
  const tickets = createLiveTickets({ storage: f.storage, audience, key, hostReports });
  const mint = () => tickets.mint({ objectId: f.input.evidence.document.objectId }, scope);
  const actor = liveBrowserActor(scope);
  const rowCount = (table: string) =>
    Number(f.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n);
  const enrollment = () => ({
    principals: rowCount("sync_relay_link_principals"),
    session: f.storage.findLinkSessionByCapabilityHash(scope.capabilityHash),
    usage: f.raw
      .prepare("SELECT usage_bytes FROM sync_relay_workspace_usage WHERE workspace_id='workspace'")
      .get()!.usage_bytes,
    revision: f.raw
      .prepare("SELECT discussion_revision FROM sync_relay_shares WHERE share_id=?")
      .get(scope.shareId)!.discussion_revision,
  });
  return {
    ...f,
    scope,
    actor,
    tickets,
    mint,
    report,
    hostReports,
    rowCount,
    enrollment,
  };
}

it("enrolls a fresh authenticated editor without a comment and persists server-derived link attribution", async () => {
  const f = setup();
  const resolver = createLinkLiveBrowserResolver({
    publicEditRelease: { version: 1 },
    storage: f.storage,
    linkKey: key,
  });
  const request = new Request(`${audience}/private`, {
    method: "POST",
    headers: {
      authorization: `LinkCapability ${bearer}`,
      "x-dohc-link-profile-secret": profile,
    },
    body: JSON.stringify({ principalId: "forged", workspaceId: "other" }),
  });
  expect(await resolver.resolve(request, "abcdefghijkl")).toEqual(f.scope);
  expect(request.bodyUsed).toBe(false);
  const before = f.enrollment();
  expect(await f.report()).not.toBeNull();
  expect(f.enrollment()).toEqual(before);
  const minted = await f.mint();
  expect(minted).not.toBeNull();
  const ticket = await f.tickets.redeem(minted!.token, f.scope);
  expect(ticket?.authority.principalKind).toBe("link");
  expect(f.rowCount("sync_relay_share_discussion_messages")).toBe(0);
  const principal = f.storage.findLinkSessionByCapabilityHash(f.scope.capabilityHash)!.principalId;
  expect(f.storage.getLinkPrincipal(principal!)?.displayName).toBeNull();
  const result = f.storage.commitLiveUpdateJournal(f.capture(f.update(), "link-edit", f.actor));
  expect(result.result.kind).toBe("accepted");
  expect(result.admitted?.metadata.accepted.authority).toEqual({
    principalKind: "link",
    principalId: principal,
    grantId: "grant",
    grantGeneration: 4,
  });
  expect(
    f.raw
      .prepare("SELECT principal_kind, principal_id, grant_id FROM sync_relay_live_update_journal")
      .get(),
  ).toEqual({ principal_kind: "link", principal_id: principal, grant_id: "grant" });
  expect(JSON.stringify(result)).not.toContain(f.scope.capabilityHash);
  expect(JSON.stringify(ticket)).not.toContain(f.scope.sessionId);
});

type State = ReturnType<typeof setup>;
const mutations: Array<[string, (f: State) => void]> = [
  [
    "revoked grant",
    (f) => f.raw.exec("UPDATE sync_relay_share_grants SET status='revoked', revoked_at_ms=1000"),
  ],
  [
    "selector losing the file",
    (f) =>
      f.raw
        .prepare("UPDATE sync_relay_shares SET selector_json=?")
        .run(JSON.stringify({ paths: ["elsewhere"], versionId: null })),
  ],
];

it.each(mutations)(
  "rechecks %s after validation without a journal write or receipt",
  async (_name, mutate) => {
    const f = setup(),
      minted = await f.mint();
    expect(await f.tickets.redeem(minted!.token, f.scope)).not.toBeNull();
    const input = f.capture(f.update(), "refused-link-edit", f.actor);
    const before = f.journalRows();
    mutate(f);
    const result = f.storage.commitLiveUpdateJournal(input);
    expect(result.result.kind).toBe("refused");
    expect(result.admitted).toBeNull();
    expect(f.journalRows()).toEqual(before);
  },
);

it("keeps ticket and profile continuity through refresh while retiring the old bearer", async () => {
  const f = setup(),
    minted = await f.mint();
  const old = f.storage.findLinkSessionByCapabilityHash(f.scope.capabilityHash)!;
  const next = {
    ...f.scope,
    capabilityHash: hashLinkBearer(Buffer.alloc(32, 4).toString("base64url"), key),
  };
  expect(
    f.storage.replaceLinkSession({
      currentSession: old,
      session: {
        sessionId: next.sessionId,
        capabilityHash: next.capabilityHash,
        grantId: next.grantId,
        generation: 4,
        mintedAtMs: 1000,
        expiresAtMs: 70_000,
      },
      guard() {},
    }),
  ).toBe(true);
  expect(f.rowCount("sync_relay_live_session_tickets")).toBe(1);
  expect(f.storage.findLinkSessionByCapabilityHash(old.capabilityHash)).toBeNull();
  expect(f.storage.findLinkSessionByCapabilityHash(next.capabilityHash)).toMatchObject({
    sessionId: old.sessionId,
    principalId: old.principalId,
  });
  expect(await f.tickets.redeem(minted!.token, f.scope)).toBeNull();
  const tickets = createLiveTickets({
    storage: f.storage,
    audience,
    key,
    hostReports: {
      currentBinding: async (context, objectId) => {
        const current = f.storage.resolveLiveObjectHostBinding(context, objectId);
        return current.kind === "current"
          ? { connection: current.host, binding: current.binding }
          : null;
      },
    },
  });
  expect((await tickets.redeem(minted!.token, next))?.authority.principalId).toBe(old.principalId);
  expect(await tickets.redeem(minted!.token, next)).toBeNull();
  const fresh = await tickets.mint({ objectId: f.input.evidence.document.objectId }, next);
  const redeemed = await tickets.redeem(fresh!.token, next);
  expect(redeemed?.authority.principalId).toBe(old.principalId);
  expect(
    f.storage.commitLiveUpdateJournal(
      f.capture(f.update(), "refreshed-edit", liveBrowserActor(next)),
    ).result.kind,
  ).toBe("accepted");
  expect(f.rowCount("sync_relay_link_principals")).toBe(1);
});

it("rejects profile/session/grant/workspace/kind replay and consumes exactly once", async () => {
  const f = setup(),
    minted = await f.mint();
  for (const context of [
    { ...f.scope, profileTokenHash: hashLinkProfileSecret("another", key) },
    { ...f.scope, sessionId: "other" },
    { ...f.scope, grantId: "other" },
    { ...f.scope, workspaceId: "other" },
    { ...f.scope, shareId: "other" },
    {
      kind: "named" as const,
      userId: "reader",
      workspaceId: "workspace",
      shareId: "share",
      grantId: "grant",
    },
  ])
    expect(await f.tickets.redeem(minted!.token, context)).toBeNull();
  const results = await Promise.all([
    f.tickets.redeem(minted!.token, f.scope),
    f.tickets.redeem(minted!.token, f.scope),
  ]);
  expect(results.filter(Boolean)).toHaveLength(1);
});
