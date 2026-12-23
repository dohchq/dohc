import { afterEach, expect, it, vi } from "vitest";
import { LIVE_FRAME_DECLARED_SUBMIT_MAX_BYTES } from "@dohc/live-session-contract/live-frame";
import { createNamedDesktopLive } from "./namedDesktopLive";
import { createNamedFrameChanges } from "./namedLiveFrameHost";
import { fixture as ticketFixture, binding, scope } from "./liveTickets.test-helper";
import { moment, sha256 } from "./testing";

// A recipient opens a record of a list that a shared canvas includes, on a
// server that hosts such records. The open asks for hosting once, before any
// wait, and a refusal answers at once.

const relayHost = "relay.example.test",
  origin = "https://share.example.test";
const CANVAS = "canvas-11111111-2222-4333-8444-555555555555";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

async function fixture(options: { level?: "comment" | "edit" } = {}) {
  const hostBlocked = vi.fn(
    (_document: { workspaceId: string; objectId: string }): string | undefined => undefined,
  );
  const f = await ticketFixture();
  cleanups.push(f.close);
  f.storage.claimWorkspaceIdentity({
    workspaceId: scope.workspaceId,
    replicationEpoch: "epoch",
    streamIdentity: "stream",
  });
  // The owner shared a canvas that includes the list in `docs`, whose record is the page.
  const marker = "x\n";
  f.storage.putBlob({
    workspaceId: scope.workspaceId,
    sha256: sha256(marker),
    content: new TextEncoder().encode(marker),
    createdAtMs: 1,
  });
  const { payload, ...op } = moment("docs/collection.yaml", marker, {
    originSeq: f.storage.maxOriginSeq(scope.workspaceId, "owner-desktop") + 1,
    objectId: "list",
  });
  f.storage.appendLogBatch({
    workspaceId: scope.workspaceId,
    originId: "owner-desktop",
    ops: [{ ...op, payloadJson: JSON.stringify({ ...payload, recordedAtMs: 1 }) }],
  });
  f.raw
    .prepare(
      "INSERT INTO sync_relay_shares(share_id,workspace_id,granter_user_id,selector_json,created_at_ms) VALUES ('canvas-share',?,'owner-1',?,1)",
    )
    .run(scope.workspaceId, JSON.stringify({ paths: [CANVAS], versionId: null }));
  f.raw
    .prepare(
      "INSERT INTO sync_relay_canvas_share_collections VALUES ('canvas-share','docs','list',?,NULL)",
    )
    .run(f.storage.shareLogHead(scope.workspaceId));
  f.raw
    .prepare(`INSERT INTO sync_relay_share_grants(grant_id,share_id,principal_kind,principal_user_id,principal_email,access,generation,status,created_at_ms,revoked_at_ms,parent_grant_id)
      VALUES ('recipient-grant','canvas-share','user','recipient-1',NULL,?,1,'active',1,NULL,NULL)`)
    .run(options.level ?? "edit");
  const tickets = {
    mint: vi.fn(async () => null as { token: string; expiresAtMs: number } | null),
  };
  const changes = createNamedFrameChanges(16);
  const live = createNamedDesktopLive({
    storage: f.storage,
    publicOrigin: origin,
    hosts: new Set([relayHost]),
    tickets: tickets as never,
    changes,
    resolveActor: async (request: Request, workspaceId: string) =>
      ({
        userId:
          request.headers.get("authorization") === "Bearer recipient"
            ? "recipient-1"
            : scope.userId,
        workspaceId,
      }) as never,
    hostsMemberDocuments: () => true,
    hostBlocked,
    readinessLimits: { maxPendingRequests: 8, maxPendingPerUser: 4, timeoutMs: 5000 },
    limits: {
      maxSessions: 10,
      retentionMs: 60000,
      maxPendingRequests: 4,
      maxRequestBytes: 16384,
      maxResponseBytes: 16384,
      timeoutMs: 5000,
    },
    editorLimits: {
      provider: {
        frames: {
          receive: {
            maxFrameBytes: LIVE_FRAME_DECLARED_SUBMIT_MAX_BYTES,
            maxStateVectorBytes: 1024,
            maxUpdateBytes: 4096,
            maxSyncBytes: 4096,
          },
          maxQueuedBytes: 4096,
          maxQueuedFrames: 32,
          maxControlBytes: 4096,
          maxControlFrames: 8,
          maxAssemblyBytes: 4096,
        },
        maxPendingUpdateBytes: 8192,
        maxPendingUpdates: 4,
        maxDeliveryAttempts: 3,
      },
      maxHttpResponseBytes: 4096,
      maxSocketBufferedBytes: 4096,
      connectTimeoutMs: 1000,
      sendTimeoutMs: 1000,
      drainPollMs: 10,
    },
  });
  const enroll = vi.spyOn(f.storage, "ensureOwnedLiveDocument");
  function post(
    route: "open" | "ready",
    body: { shareId: string; path: string } = {
      shareId: "canvas-share",
      path: binding.currentPath,
    },
    who = "recipient",
    signal?: AbortSignal,
  ) {
    return live.handle(
      new Request(`https://${relayHost}/sync/live/desktop-${route}`, {
        method: "POST",
        headers: {
          host: relayHost,
          authorization: `Bearer ${who}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal,
      }),
    );
  }
  return { ...f, live, tickets, changes, enroll, post, hostBlocked };
}

it("asks the server to host a shared list's record once before waiting for its host, then admits once the host is ready", async () => {
  const f = await fixture();
  const waiting = f.post("open");
  await vi.waitFor(() => expect(f.tickets.mint).toHaveBeenCalledTimes(1));
  expect(f.enroll).toHaveBeenCalledTimes(1);
  expect(f.enroll.mock.calls[0]![0]).toMatchObject({
    intent: "member-open",
    userId: "recipient-1",
    workspaceId: scope.workspaceId,
    path: binding.currentPath,
  });
  expect(f.storage.readServiceHostEnrollment(scope.workspaceId, binding.currentPath)).toMatchObject(
    { enabled: true, ownerUserId: "owner-1", shareId: "canvas-share" },
  );
  f.tickets.mint.mockResolvedValue({ token: "ab".repeat(32), expiresAtMs: 61_000 });
  f.changes.notify(binding);
  const response = await waiting;
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    shareId: "canvas-share",
    grantId: "recipient-grant",
    path: binding.currentPath,
  });
  expect(f.enroll).toHaveBeenCalledTimes(1);
});

// A change that narrows the recipient's access wakes the open, which re-checks
// and refuses now rather than at its request timeout (5 s). Each kind of
// change and the waits it wakes: desktopReadinessChanges.test.ts.
it.each(["a revoke", "a lower level"])(
  "refuses a recipient's waiting open at once after %s",
  async (change) => {
    const f = await fixture();
    let status: number | undefined;
    void f.post("open").then((response) => (status = response.status));
    await vi.waitFor(() => expect(f.tickets.mint).toHaveBeenCalledTimes(1));
    const grant = { shareId: "canvas-share", grantId: "recipient-grant" };
    const changed =
      change === "a revoke"
        ? f.storage.revokeShareGrant({ ...grant, revokedAtMs: 9 })
        : f.storage.retuneNamedShareGrant({
            ...grant,
            access: "view",
            changedAtMs: 9,
            guard() {},
          });
    expect(changed.ok).toBe(true);
    await vi.waitFor(() => expect(status).toBe(404), { timeout: 1000 });
    expect(f.tickets.mint).toHaveBeenCalledTimes(1);
  },
);

it("refuses a recipient's open at Comment at once and hosts nothing", async () => {
  const f = await fixture({ level: "comment" });
  expect((await f.post("open")).status).toBe(404);
  expect(f.tickets.mint).not.toHaveBeenCalled();
  expect(f.storage.readServiceHostEnrollment(scope.workspaceId, binding.currentPath)).toBeNull();
});

it("starts no hosting for an ordinary path share's open", async () => {
  const f = await fixture();
  const cancel = new AbortController();
  const waiting = f.post(
    "open",
    { shareId: scope.shareId, path: binding.currentPath },
    "reader",
    cancel.signal,
  );
  await vi.waitFor(() => expect(f.tickets.mint).toHaveBeenCalledTimes(1));
  cancel.abort();
  expect((await waiting).status).toBe(404);
  expect(f.enroll).not.toHaveBeenCalled();
  expect(f.storage.readServiceHostEnrollment(scope.workspaceId, binding.currentPath)).toBeNull();
});

// A document with no live-editing history waits for its owner's desktop to
// start one. The recipient's open says so at once, even when the host blocks it
// while the open waits, and the readiness wait keeps waiting for the host.
it("answers 409 at once for a page with no live-editing history", async () => {
  const f = await fixture();
  f.hostBlocked.mockReturnValue("without-lineage");
  const response = await f.post("open");
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ ok: false, code: "live-document-without-lineage" });
  expect(f.hostBlocked).toHaveBeenCalledWith({
    workspaceId: scope.workspaceId,
    objectId: binding.objectId,
  });
  expect(f.tickets.mint).not.toHaveBeenCalled();
});
