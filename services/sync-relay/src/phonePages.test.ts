import { afterEach, expect, it, vi } from "vitest";
import type { ResolveAccountSession, StoredAccountSession } from "@dohc/workspace-auth/session";
import { errorResponse } from "./errors";
import type { LiveTicketScope } from "./liveBrowserContext";
import { binding, scope } from "./liveTickets.test-helper";
import { personalRouteFixture } from "./personalLiveDocumentRoutes.test-helper";
import { liveEditors } from "./liveEditors";
import { RECLAIM_MIN_HOLD_MS } from "./liveHostingLimits";
import { createPhonePages, PHONE_OWNER_DOCUMENTS_PER_ACCOUNT } from "./phonePages";
import { selfHostLiveProfile } from "./selfHostLiveProfile";
import { fenceAccount, initializeAccountDeletion } from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import { createLiveJournalHistoryAuthority } from "./storage/liveJournalHistory";
import { seedCurrentFiles } from "./testing/seedCurrentFiles";
import {
  browserHeaders,
  sessionFromMatch,
  testAccountRoute,
  testBrowser,
} from "./testing/accountRoute";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});

// The personal route fixture's activation namespace, which its `ready()` retains an activation under.
const namespace = "personal-live-route-test";
const editorLimits = selfHostLiveProfile().editor;

// `Bearer session:<user>:<session>:<kind>`, or the cookie `account=<user>:<session>:<kind>`, as the relay's phone-capable resolver answers them.
const resolveAccountSession: ResolveAccountSession = async (request) => {
  const match =
    /^Bearer session:([\w-]+):([\w-]+):(phone|desktop|browser)$/u.exec(
      request.headers.get("authorization") ?? "",
    ) ??
    /^account=([\w-]+):([\w-]+):(phone|desktop|browser)$/u.exec(
      request.headers.get("cookie") ?? "",
    );
  return sessionFromMatch(match);
};

/**
 * The personal route fixture's workspace, with docs/a.md and the fake live
 * host, behind the account operation route on a server that keeps no copies.
 * docs/a.md has a live lineage on main, as a desktop's first open leaves it.
 */
async function phone(
  options: {
    blocked?: (doc: {
      workspaceId: string;
      objectId: string;
    }) => "seed-fidelity" | "without-lineage" | undefined;
  } = {},
) {
  // Without the agents' route, whose readiness would attach a second history authority to the same storage.
  const f = await personalRouteFixture(
    (close) => {
      cleanup.push(close);
    },
    { live: false },
  );
  let now = 2_000;
  // The session table, as the uncached read finds it. The phone's sign-in ends sooner than its resolver says.
  const stored = new Map<string, StoredAccountSession>([
    ["phone-1", { userId: "owner-1", expiresAtMs: 2_020, clientKind: "phone" }],
    ["browser-1", { userId: "owner-1", expiresAtMs: 2_020, clientKind: "browser" }],
  ]);
  const sessions = {
    read: vi.fn(
      async (ids: readonly string[]) =>
        new Map(
          ids.flatMap((id): Array<[string, StoredAccountSession]> => {
            const session = stored.get(id);
            return session ? [[id, session]] : [];
          }),
        ),
    ),
  };
  const mint = vi.fn(
    async (_input: unknown, ticketScope: LiveTicketScope, _signal?: AbortSignal) => ({
      token: "ticket-token",
      expiresAtMs:
        ticketScope.kind === "owner"
          ? Math.min(now + 30_000, ticketScope.sessionExpiresAtMs)
          : now + 30_000,
    }),
  );
  let sequence = 100;
  /** A Y.Doc update for the object reaches the relay in `versionId`, as a desktop's first live open publishes one. */
  const publish = (objectId: string, versionId = "main") =>
    f.raw
      .prepare(
        "INSERT INTO sync_relay_log(workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms,relay_seq) VALUES (?,'desktop',?,'ydoc.update',?,2,?)",
      )
      .run(scope.workspaceId, sequence, JSON.stringify({ objectId, versionId }), sequence++);
  publish(binding.objectId);
  const reconcile = vi.fn();
  const pages = createPhonePages({
    storage: f.storage,
    history: createLiveJournalHistoryAuthority({ namespace, reconciled: true }),
    host: {
      ...f.host,
      ...(options.blocked ? { blocked: options.blocked } : {}),
      reconcile,
    },
    supported: () => true,
    tickets: { mint },
    sessions,
    nowMs: () => now,
    editorLimits,
  });
  const route = testAccountRoute({
    storage: f.storage,
    resolveAccountSession,
    // No copies: a page open never visits one.
    copies: () => undefined,
    nowMs: () => now,
    phonePages: () => pages,
    browser: testBrowser,
  });
  /** The phone's openPage, as `user:session:kind`, answered with its status and body. */
  async function open(path: string, as = "owner-1:phone-1:phone", expectedObjectId?: string) {
    const response = await route(
      new Request(`http://relay.test/sync/${scope.workspaceId}/ops/openPage`, {
        method: "POST",
        headers: { authorization: `Bearer session:${as}`, "content-type": "application/json" },
        body: JSON.stringify({ path, expectedObjectId }),
      }),
      { route: "account-operation", workspaceId: scope.workspaceId, operation: "openPage" },
    ).catch((error: unknown) => errorResponse(error));
    return { status: response.status, body: (await response.json()) as unknown };
  }
  /** The owner's browser's openPage as share-web forwards it. An empty header in `headers` is left out. */
  async function browserOpen(path: string, headers: Record<string, string> = {}) {
    const response = await route(
      new Request(`http://relay.test/sync/${scope.workspaceId}/ops/openPage`, {
        method: "POST",
        headers: browserHeaders(headers),
        body: JSON.stringify({ path }),
      }),
      { route: "account-operation", workspaceId: scope.workspaceId, operation: "openPage" },
    ).catch((error: unknown) => errorResponse(error));
    return { status: response.status, body: (await response.json()) as unknown };
  }
  return {
    ...f,
    open,
    browserOpen,
    mint,
    sessions,
    stored,
    publish,
    reconcile,
    setNow: (value: number) => {
      now = value;
    },
  };
}

const answer = (result: unknown) => ({ status: 200, body: { ok: true, result } });
const preparing = answer({ status: "preparing" });
const refused = (reason: string) => answer({ status: "refused", reason });
const notFound = { status: 404, body: expect.objectContaining({ ok: false, code: "not_found" }) };
const ready = answer({
  status: "ready",
  objectId: binding.objectId,
  lineageClaimId: binding.lineageClaimId,
  ticket: "ticket-token",
  expiresAtMs: 2_020,
  // The phone's editor takes its bounds from the answer, so they never drift from the relay's.
  editorLimits,
});

it("explains a stopped page at its new name without resuming it from the phone", async () => {
  const f = await phone();
  const path = "notes/plan.md";
  const target = "notes/itinerary.md";
  const objectId = "plan";
  const owner = { workspaceId: scope.workspaceId, ownerUserId: "owner-1", guard() {} };
  f.seed(path, objectId);
  f.publish(objectId);
  expect(await f.open(path)).toEqual(preparing);
  f.storage.setServiceHostEnrollmentEnabled({
    ...owner,
    path,
    enabled: false,
    retire: true,
    nowMs: 2001,
  });
  const paused = answer({ status: "refused", reason: "paused", objectId });
  expect(await f.open(path)).toEqual(paused);
  f.host.diverged.mockReturnValue(true);
  expect(await f.open(path)).toEqual(refused("document-unavailable"));
  expect(await f.browserOpen(path)).toEqual(refused("paused"));
  f.host.diverged.mockReturnValue(false);
  vi.spyOn(f.storage, "hasServiceHostConflictEffect").mockReturnValueOnce(true);
  expect(await f.open(path)).toEqual(refused("document-unavailable"));
  f.raw
    .prepare(
      `INSERT INTO sync_relay_object_moments(workspace_id,object_id,relay_seq,moment_id,version_id,path,blob_sha256,content_kind,byte_length,recorded_at_ms)
      VALUES (?,?,2,'move-plan','main',?,?,'text',1,2002)`,
    )
    .run(scope.workspaceId, objectId, target, "b".repeat(64));
  seedCurrentFiles(f.path);
  expect(await f.open(target)).toEqual(refused("document-unavailable"));
  f.storage.releaseServiceHostEnrollment({ workspaceId: scope.workspaceId, objectId, nowMs: 2003 });
  const stopped = f.storage.readServiceHostEnrollment(scope.workspaceId, path);
  expect(await f.open(target, undefined, "old-object")).toEqual(refused("missing"));
  expect(await f.browserOpen(target)).toEqual(refused("document-unavailable"));
  const finishDrain = liveEditors(f.storage).beginWorkspaceDrain(scope.workspaceId);
  expect(await f.open(target)).toEqual(refused("document-unavailable"));
  finishDrain();
  expect(await f.open(target, undefined, objectId)).toEqual(paused);
  expect(f.storage.readServiceHostEnrollment(scope.workspaceId, path)).toEqual(stopped);
  expect(f.mint).not.toHaveBeenCalled();

  f.storage.ensureOwnedLiveDocument({
    ...owner,
    path: target,
    intent: "owner-resume",
    nowMs: 2004,
  });
  expect(await f.open(target, undefined, objectId)).toEqual(preparing);
});

it("checks a widget's original object before enrolling or minting a ticket", async () => {
  const f = await phone();
  f.ready();
  expect(await f.open(binding.currentPath, undefined, "old-object")).toEqual(refused("missing"));
  expect(f.read()).toBeNull();
  expect(f.mint).not.toHaveBeenCalled();
  expect(await f.open(binding.currentPath, undefined, binding.objectId)).toEqual(ready);
});

it("answers a secret file's page exactly as a missing page, and enrolls nothing", async () => {
  const f = await phone();
  f.seed("a/.env/b.md", "secret-object");
  f.publish("secret-object");
  const missing = await f.open("docs/missing.md");
  expect(missing).toEqual(refused("missing"));
  for (const path of ["a/.env/b.md", ".env", "docs/.env.local"])
    expect(await f.open(path), path).toEqual(missing);
  expect(f.storage.listServiceHostEnrollments(scope.workspaceId)).toEqual([]);
});

it("refuses a desktop sign-in, another account, and a workspace hidden from the phone alike, and enrolls nothing", async () => {
  const f = await phone();
  f.ready();
  expect(await f.open(binding.currentPath, "owner-1:desktop-1:desktop")).toEqual(notFound);
  expect(await f.open(binding.currentPath, "owner-2:phone-2:phone")).toEqual(notFound);
  f.storage.setShowOnPhone({
    userId: "owner-1",
    workspaceId: scope.workspaceId,
    showOnPhone: false,
  });
  expect(await f.open(binding.currentPath)).toEqual(notFound);
  expect(f.read()).toBeNull();
  expect(f.mint).not.toHaveBeenCalled();
});

it("mints a ticket from a fresh read of the phone's sign-in, ending with it", async () => {
  const f = await phone();
  f.ready();
  expect(await f.open(binding.currentPath)).toEqual(ready);
  expect(f.sessions.read).toHaveBeenCalledWith(["phone-1"]);
  expect(f.mint).toHaveBeenCalledWith(
    { objectId: binding.objectId },
    {
      kind: "owner",
      workspaceId: scope.workspaceId,
      userId: "owner-1",
      sessionId: "phone-1",
      sessionExpiresAtMs: 2_020,
    },
    expect.any(AbortSignal),
  );
  // The resolver still admits the sign-in, but the session table no longer holds it as a current phone.
  f.stored.set("phone-1", { userId: "owner-1", expiresAtMs: 2_020, clientKind: "desktop" });
  expect(await f.open(binding.currentPath)).toEqual(notFound);
  f.stored.set("phone-1", { userId: "owner-1", expiresAtMs: 2_000, clientKind: "phone" });
  expect(await f.open(binding.currentPath)).toEqual(notFound);
  f.stored.delete("phone-1");
  expect(await f.open(binding.currentPath)).toEqual(notFound);
  expect(f.mint).toHaveBeenCalledTimes(1);
});

it("opens a page for the owner's browser through share-web, whatever Show on phone says, with a ticket for its sign-in", async () => {
  const f = await phone();
  f.ready();
  f.storage.setShowOnPhone({
    userId: "owner-1",
    workspaceId: scope.workspaceId,
    showOnPhone: false,
  });
  expect(await f.browserOpen(binding.currentPath)).toEqual(ready);
  expect(f.mint).toHaveBeenCalledWith(
    { objectId: binding.objectId },
    expect.objectContaining({ kind: "owner", userId: "owner-1", sessionId: "browser-1" }),
    expect.any(AbortSignal),
  );
  // The phone still needs Show on phone.
  expect(await f.open(binding.currentPath)).toEqual(notFound);
});

it("answers another account, a member, a fenced owner, and a browser share-web did not send exactly as a missing workspace", async () => {
  const f = await phone();
  f.ready();
  // member-1 holds an Edit grant on a share of the whole workspace, as members did.
  f.raw
    .prepare("UPDATE sync_relay_shares SET selector_json=? WHERE share_id=?")
    .run(JSON.stringify({ kind: "workspace" }), scope.shareId);
  for (const headers of <Record<string, string>[]>[
    { cookie: "account=owner-2:browser-2:browser" },
    { cookie: "account=member-1:browser-3:browser" },
    // A phone's or a desktop's sign-in never opens through share-web.
    { cookie: "account=owner-1:phone-1:phone" },
    { cookie: "account=owner-1:desktop-1:desktop" },
    { cookie: "" },
    { cookie: "account=unknown" },
    { origin: "https://elsewhere.test" },
    { origin: "" },
    { "x-dohc-relay-exchange-key": "x".repeat(43) },
    { "x-dohc-relay-exchange-key": "" },
  ])
    expect(await f.browserOpen(binding.currentPath, headers), JSON.stringify(headers)).toEqual(
      notFound,
    );
  // A browser's sign-in presented as a Bearer, as a phone's is, is refused too.
  expect(await f.open(binding.currentPath, "owner-1:browser-1:browser")).toEqual(notFound);
  const context = f.storage as StorageContext;
  initializeAccountDeletion(context, "deletion-key");
  fenceAccount(context, "deletion-key", "owner-1", "owner-1@dohc.test");
  expect(await f.browserOpen(binding.currentPath)).toEqual(notFound);
  expect(f.mint).not.toHaveBeenCalled();
  expect(f.read()).toBeNull();
});

it("evicts idle, disconnected, share-covered, and fidelity-blocked owner enrollments at the 16-page cap while protecting active editors", async () => {
  const blockedIds = new Set<string>();
  const f = await phone({
    blocked: (doc) => (blockedIds.has(doc.objectId) ? "seed-fidelity" : undefined),
  });
  f.revoke();
  const markLive = (objectId: string) =>
    f.raw
      .prepare(
        "UPDATE sync_relay_service_host_enrollments SET state='live', reason=NULL WHERE workspace_id=? AND object_id=?",
      )
      .run(scope.workspaceId, objectId);

  // Fill all 16 owner-demand slots with freshly opened pages.
  for (let i = 0; i < PHONE_OWNER_DOCUMENTS_PER_ACCOUNT; i++) {
    const path = `notes/p${i}.md`;
    const objectId = `obj-p${i}`;
    f.seed(path, objectId);
    f.publish(objectId);
    f.setNow(2_000 + i * 10);
    expect(await f.open(path)).toEqual(preparing);
    markLive(objectId);
  }
  f.seed("notes/p16.md", "obj-p16");
  f.publish("obj-p16");

  // All 16 are freshly enrolled within RECLAIM_MIN_HOLD_MS with no completed editor session: refuses live_host_full.
  expect(await f.open("notes/p16.md")).toEqual(refused("live_host_full"));

  // Tier 3: once p0 completes a live editor session and disconnects, reopening p0 protects it from immediate eviction.
  const editors = liveEditors(f.storage);
  editors.acquire({ workspaceId: scope.workspaceId, objectId: "obj-p0" })();
  f.setNow(2_500);
  expect(await f.open("notes/p0.md")).toEqual(preparing);
  markLive("obj-p0");
  expect(await f.open("notes/p16.md")).toEqual(refused("live_host_full"));
  // Once p0 disconnects AFTER its latest open, opening p16 evicts p0 immediately.
  editors.acquire({ workspaceId: scope.workspaceId, objectId: "obj-p0" })();
  expect(await f.open("notes/p16.md")).toEqual(preparing);
  markLive("obj-p16");
  expect(f.storage.readServiceHostEnrollment(scope.workspaceId, "notes/p0.md")?.retired).toBe(true);
  expect(f.storage.readServiceHostEnrollment(scope.workspaceId, "notes/p16.md")?.retired).toBe(
    false,
  );

  // Tier 2: advancing past RECLAIM_MIN_HOLD_MS evicts LRU p2 when p1 has an active connected editor.
  const keepP1 = editors.acquire({ workspaceId: scope.workspaceId, objectId: "obj-p1" });
  f.seed("notes/p17.md", "obj-p17");
  f.publish("obj-p17");
  f.setNow(2_000 + RECLAIM_MIN_HOLD_MS + 1_000);
  expect(await f.open("notes/p17.md")).toEqual(preparing);
  markLive("obj-p17");
  expect(f.storage.readServiceHostEnrollment(scope.workspaceId, "notes/p1.md")?.retired).toBe(
    false,
  );
  expect(f.storage.readServiceHostEnrollment(scope.workspaceId, "notes/p2.md")?.retired).toBe(true);
  keepP1();

  // Tier 1: 16 seed-fidelity-blocked starting pages do not wedge the 16-page cap.
  const f2 = await phone({
    blocked: (doc) => (blockedIds.has(doc.objectId) ? "seed-fidelity" : undefined),
  });
  f2.revoke();
  for (let i = 0; i < PHONE_OWNER_DOCUMENTS_PER_ACCOUNT; i++) {
    const path = `lossy/l${i}.md`;
    const objectId = `obj-l${i}`;
    f2.seed(path, objectId);
    f2.setNow(2_000 + i * 10);
    expect(await f2.open(path)).toEqual(preparing);
    blockedIds.add(objectId);
  }
  f2.seed("lossy/clean.md", "obj-clean");
  expect(await f2.open("lossy/clean.md")).toEqual(preparing);
  expect(f2.storage.readServiceHostEnrollment(scope.workspaceId, "lossy/l0.md")?.retired).toBe(
    true,
  );
  expect(f2.storage.readServiceHostEnrollment(scope.workspaceId, "lossy/clean.md")?.retired).toBe(
    false,
  );

  // Tier 0: when an owner-demand doc is covered by an active Edit share, drops owner_demand=0 without retiring it.
  const f3 = await phone();
  f3.seed("docs/shared-0.md", "obj-s0");
  f3.publish("obj-s0");
  expect(await f3.open("docs/shared-0.md")).toEqual(preparing);
  for (let i = 1; i < PHONE_OWNER_DOCUMENTS_PER_ACCOUNT; i++) {
    const path = `notes/o${i}.md`;
    const objectId = `obj-o${i}`;
    f3.seed(path, objectId);
    f3.publish(objectId);
    f3.setNow(2_000 + i * 10);
    expect(await f3.open(path)).toEqual(preparing);
  }
  f3.seed("notes/extra.md", "obj-extra");
  f3.publish("obj-extra");
  expect(await f3.open("notes/extra.md")).toEqual(preparing);
  expect(f3.storage.readServiceHostEnrollment(scope.workspaceId, "docs/shared-0.md")).toMatchObject(
    { retired: false, enabled: true, ownerDemand: false },
  );
  expect(f3.storage.readServiceHostEnrollment(scope.workspaceId, "notes/extra.md")).toMatchObject({
    retired: false,
    enabled: true,
    ownerDemand: true,
  });
});
