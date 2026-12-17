import { afterEach, expect, it, vi } from "vitest";
import { TokenBucketLimiter } from "@dohc/service-http";
import {
  UnauthorizedError,
  type ResolveAccountSession,
  type StoredAccountSession,
} from "@dohc/workspace-auth/session";
import { createAccountFeedWaits } from "./accountFeed";
import { createAccountOperationRoute } from "./accountOperationRoutes";
import { createChatWakeWaits } from "./chatWakeRoutes";
import { DiscussionActivityHub } from "./discussionActivity";
import { errorResponse } from "./errors";
import { hashRelayExchangeKey, verifyRelayExchangeKey } from "./linkSecurity";
import type { LiveTicketScope } from "./liveBrowserContext";
import { binding, scope } from "./liveTickets.test-helper";
import { personalRouteFixture } from "./personalLiveDocumentRoutes.test-helper";
import { LIVE_MARKDOWN_SEED_MAX_BYTES } from "@dohc/live-session-contract/limits";
import { parseAccessRule } from "@dohc/security-contract/access-rules";
import { liveEditors } from "./liveEditors";
import { RECLAIM_MIN_HOLD_MS } from "./liveHostingLimits";
import {
  createPhoneMemberLiveSessions,
  createPhonePages,
  PHONE_OWNER_DOCUMENTS_PER_ACCOUNT,
} from "./phonePages";
import { pauseLiveRoom } from "./storage/liveRoomPauses";
import { WORKSPACE_SHARE_SELECTOR_JSON } from "./storage/workspaceMembers";
import { selfHostLiveProfile } from "./selfHostLiveProfile";
import { fenceAccount, initializeAccountDeletion } from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import { createLiveJournalHistoryAuthority } from "./storage/liveJournalHistory";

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
  if (!match) throw new UnauthorizedError();
  return {
    userId: match[1]!,
    sessionId: match[2]!,
    expiresAtMs: Number.MAX_SAFE_INTEGER,
    clientKind: match[3] as "phone" | "desktop" | "browser",
  };
};
const SHARE_WEB = "https://share.test",
  EXCHANGE_KEY = "k".repeat(43);

/**
 * The personal route fixture's workspace, with docs/a.md and the fake live
 * host, behind the account operation route on a server that keeps no copies.
 * docs/a.md has a live lineage on main, as a desktop's first open leaves it.
 */
async function phone(
  options: {
    waitMs?: number;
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
    ...(options.waitMs === undefined ? {} : { waitMs: options.waitMs }),
  });
  const hub = new DiscussionActivityHub();
  const route = createAccountOperationRoute({
    storage: f.storage,
    resolveAccountSession,
    // No copies: a page open never visits one.
    copies: () => undefined,
    nowMs: () => now,
    limiter: new TokenBucketLimiter(1_000, 1_000, 4_096),
    feedWaits: createAccountFeedWaits(f.storage, hub),
    wakeWaits: createChatWakeWaits(f.storage, hub),
    phonePages: () => pages,
    browser: {
      origin: SHARE_WEB,
      hasExchangeKey: (request) =>
        verifyRelayExchangeKey(
          request.headers.get("x-dohc-relay-exchange-key"),
          hashRelayExchangeKey(EXCHANGE_KEY),
        ),
    },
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
    const sent = {
      cookie: "account=owner-1:browser-1:browser",
      origin: SHARE_WEB,
      "x-dohc-relay-exchange-key": EXCHANGE_KEY,
      "content-type": "application/json",
      ...headers,
    };
    const response = await route(
      new Request(`http://relay.test/sync/${scope.workspaceId}/ops/openPage`, {
        method: "POST",
        headers: Object.fromEntries(Object.entries(sent).filter(([, value]) => value !== "")),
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

it("answers a page moved to a secret path while its ticket is minted exactly as a missing page", async () => {
  const f = await phone();
  f.ready();
  f.mint.mockImplementationOnce(async () => {
    f.raw
      .prepare("INSERT INTO sync_relay_current_files VALUES (?,'main','a/.env/b.md',?,'text',1)")
      .run(scope.workspaceId, "b".repeat(64));
    f.raw
      .prepare(`INSERT INTO sync_relay_object_moments(workspace_id,object_id,relay_seq,moment_id,version_id,path,blob_sha256,content_kind,byte_length,recorded_at_ms)
      VALUES (?,?,60,'moment-hidden','main','a/.env/b.md',?,'text',1,1)`)
      .run(scope.workspaceId, binding.objectId, "b".repeat(64));
    return { token: "ticket-token", expiresAtMs: 2_020 };
  });
  expect(await f.open(binding.currentPath)).toEqual(refused("missing"));
  // The path it left now holds no page, and the open answers the same.
  expect(await f.open(binding.currentPath)).toEqual(refused("missing"));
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
  // member-1 is an Edit member of the workspace.
  f.raw
    .prepare("UPDATE sync_relay_shares SET selector_json=? WHERE share_id=?")
    .run(JSON.stringify({ kind: "workspace" }), scope.shareId);
  f.raw
    .prepare(
      "INSERT INTO sync_relay_workspace_memberships (workspace_id,share_id,member_level,workspace_name,created_at_ms) VALUES (?,?,'edit','Workspace',0)",
    )
    .run(scope.workspaceId, scope.shareId);
  f.raw
    .prepare(`INSERT INTO sync_relay_workspace_members (member_id,workspace_id,grant_id,user_id,email,role,state,invited_at_ms,joined_at_ms)
    VALUES ('member',?,?,'member-1',NULL,'member','active',0,0)`)
    .run(scope.workspaceId, scope.grantId);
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

async function joinedPhone() {
  const f = await personalRouteFixture(
    (close) => {
      cleanup.push(close);
    },
    { live: false },
  );
  let now = Date.now();
  const stored = new Map<string, StoredAccountSession>([
    ["phone-owner", { userId: "owner-1", expiresAtMs: now + 50_000, clientKind: "phone" }],
    ["phone-m1", { userId: "member-1", expiresAtMs: now + 50, clientKind: "phone" }],
    ["phone-m2", { userId: "member-1", expiresAtMs: now + 50_000, clientKind: "phone" }],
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
  const ownerMint = vi.fn(async () => ({ token: "owner-ticket", expiresAtMs: now + 30_000 }));
  const memberMint = vi.fn(async () => ({ token: "member-ticket", expiresAtMs: now + 30_000 }));
  const memberSessions = createPhoneMemberLiveSessions({
    storage: f.storage,
    maxSessions: 16,
    now: () => now,
  });
  let sequence = 100;
  const publish = (objectId: string, versionId = "main") =>
    f.raw
      .prepare(
        "INSERT INTO sync_relay_log(workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms,relay_seq) VALUES (?,'desktop',?,'ydoc.update',?,2,?)",
      )
      .run(scope.workspaceId, sequence, JSON.stringify({ objectId, versionId }), sequence++);

  // Workspace membership with per-folder rules: docs/ Edit, readonly/ View (default), private/ excluded.
  f.raw
    .prepare("UPDATE sync_relay_shares SET selector_json=? WHERE share_id=?")
    .run(WORKSPACE_SHARE_SELECTOR_JSON, scope.shareId);
  f.raw
    .prepare(
      "UPDATE sync_relay_share_grants SET principal_user_id='member-1', access='view' WHERE grant_id=?",
    )
    .run(scope.grantId);
  f.raw
    .prepare(
      "INSERT INTO sync_relay_workspace_memberships (workspace_id,share_id,member_level,workspace_name,created_at_ms) VALUES (?,?,'view','Workspace',0)",
    )
    .run(scope.workspaceId, scope.shareId);
  f.raw
    .prepare(
      `INSERT INTO sync_relay_workspace_members (member_id,workspace_id,grant_id,user_id,email,role,state,invited_at_ms,joined_at_ms)
      VALUES ('member-1',?,?,'member-1','m1@dohc.test','member','active',0,0)`,
    )
    .run(scope.workspaceId, scope.grantId);
  const docsRule = f.storage.changeFolderRule({
    workspaceId: scope.workspaceId,
    actorUserId: "owner-1",
    change: { kind: "create", folder: "docs", rule: parseAccessRule("members: edit\n")! },
    nowMs: 1,
  });
  expect(docsRule).toMatchObject({ ok: true });
  expect(
    f.storage.changeFolderRule({
      workspaceId: scope.workspaceId,
      actorUserId: "owner-1",
      change: {
        kind: "create",
        folder: "private",
        rule: parseAccessRule("people:\n  other@dohc.test: edit\n")!,
      },
      nowMs: 2,
    }),
  ).toMatchObject({ ok: true });

  publish(binding.objectId);
  f.seed("readonly/spec.md", "obj-spec");
  publish("obj-spec");
  f.seed("readonly/unopened.md", "obj-unopened");
  f.seed("private/secret.md", "obj-private");
  publish("obj-private");
  f.seed("docs/.env", "obj-env");
  publish("obj-env");
  f.seed("docs/.env/a.md", "obj-env-md");
  publish("obj-env-md");

  const reconcile = vi.fn();
  const copies = vi.fn(() => undefined);
  const pages = createPhonePages({
    storage: f.storage,
    history: createLiveJournalHistoryAuthority({ namespace, reconciled: true }),
    host: { ...f.host, reconcile },
    supported: () => true,
    tickets: { mint: ownerMint },
    phoneNamedTickets: { mint: memberMint },
    phoneMemberSessions: memberSessions,
    sessions,
    nowMs: () => now,
    editorLimits,
  });
  const hub = new DiscussionActivityHub();
  const route = createAccountOperationRoute({
    storage: f.storage,
    resolveAccountSession,
    copies,
    nowMs: () => now,
    limiter: new TokenBucketLimiter(1_000, 1_000, 4_096),
    feedWaits: createAccountFeedWaits(f.storage, hub),
    wakeWaits: createChatWakeWaits(f.storage, hub),
    phonePages: () => pages,
    browser: {
      origin: SHARE_WEB,
      hasExchangeKey: (request) =>
        verifyRelayExchangeKey(
          request.headers.get("x-dohc-relay-exchange-key"),
          hashRelayExchangeKey(EXCHANGE_KEY),
        ),
    },
  });
  async function open(path: string, as = "member-1:phone-m1:phone") {
    const response = await route(
      new Request(`http://relay.test/sync/${scope.workspaceId}/ops/openPage`, {
        method: "POST",
        headers: { authorization: `Bearer session:${as}`, "content-type": "application/json" },
        body: JSON.stringify({ path }),
      }),
      { route: "account-operation", workspaceId: scope.workspaceId, operation: "openPage" },
    ).catch((error: unknown) => errorResponse(error));
    return { status: response.status, body: (await response.json()) as unknown };
  }
  return {
    ...f,
    docsRule: docsRule as { ok: true; ruleId: string; revision: number },
    now: () => now,
    open,
    ownerMint,
    memberMint,
    memberSessions,
    stored,
    copies,
    reconcile,
    setNow: (value: number) => {
      now = value;
    },
  };
}

it("enrolls a joined member's Edit page with member-open, mints a phone-bound named session, and never touches ServerCopies", async () => {
  const f = await joinedPhone();
  expect(await f.open(binding.currentPath)).toEqual(preparing);
  expect(f.storage.readServiceHostEnrollment(scope.workspaceId, binding.currentPath)).toMatchObject(
    {
      enabled: true,
      ownerDemand: false,
      objectId: binding.objectId,
    },
  );
  expect(f.copies).not.toHaveBeenCalled();

  f.ready();
  const opened = await f.open(binding.currentPath);
  expect(opened).toEqual(
    answer({
      status: "ready",
      mode: "named",
      session: expect.stringMatching(/^[A-Za-z0-9_-]{12}$/),
      liveWorkspaceId: `named:${scope.grantId}`,
      objectId: binding.objectId,
      lineageClaimId: binding.lineageClaimId,
      ticket: "member-ticket",
      expiresAtMs: f.now() + 50,
      editorLimits,
    }),
  );
  expect(f.ownerMint).not.toHaveBeenCalled();
  expect(f.memberMint).toHaveBeenCalledWith(
    { objectId: binding.objectId },
    {
      kind: "named",
      workspaceId: scope.workspaceId,
      shareId: scope.shareId,
      grantId: scope.grantId,
      userId: "member-1",
    },
    expect.any(AbortSignal),
  );
  expect(f.copies).not.toHaveBeenCalled();

  const { session } = (opened.body as { result: { session: string } }).result;
  // Wrong session / wrong user / wrong token fail without consuming the valid entry.
  expect(
    f.memberSessions.take({
      discriminator: session,
      userId: "member-1",
      sessionId: "phone-m2",
      token: "member-ticket",
    }),
  ).toBeNull();
  expect(
    f.memberSessions.take({
      discriminator: session,
      userId: "owner-1",
      sessionId: "phone-m1",
      token: "member-ticket",
    }),
  ).toBeNull();
  expect(
    f.memberSessions.take({
      discriminator: session,
      userId: "member-1",
      sessionId: "phone-m1",
      token: "wrong-ticket",
    }),
  ).toBeNull();
  expect(f.memberSessions.has(session)).toBe(true);
  // Exact match succeeds once, then is consumed.
  expect(
    f.memberSessions.take({
      discriminator: session,
      userId: "member-1",
      sessionId: "phone-m1",
      token: "member-ticket",
    }),
  ).toMatchObject({
    userId: "member-1",
    sessionId: "phone-m1",
    workspaceId: scope.workspaceId,
    shareId: scope.shareId,
    grantId: scope.grantId,
    objectId: binding.objectId,
    path: binding.currentPath,
  });
  expect(f.memberSessions.has(session)).toBe(false);
});

it("refuses Read-only pages cleanly, answers hidden and out-of-reach paths as missing, and enforces live pause and Show on phone", async () => {
  const f = await joinedPhone();
  expect(await f.open("readonly/spec.md")).toEqual(refused("read-only"));
  expect(await f.open("readonly/unopened.md")).toEqual(refused("read-only"));
  expect(await f.open("private/secret.md")).toEqual(refused("missing"));
  expect(await f.open("docs/.env")).toEqual(refused("missing"));
  expect(await f.open("docs/.env/a.md")).toEqual(refused("missing"));
  expect(f.storage.listServiceHostEnrollments(scope.workspaceId)).toEqual([]);
  expect(f.copies).not.toHaveBeenCalled();

  // Desktop or browser member sessions get 404.
  expect(await f.open(binding.currentPath, "member-1:desk-1:desktop")).toEqual(notFound);
  expect(await f.open(binding.currentPath, "member-1:br-1:browser")).toEqual(notFound);

  // Live pause returns live_paused_by_owner for a member.
  pauseLiveRoom(f.storage as StorageContext, {
    document: {
      workspaceId: scope.workspaceId,
      mainVersionId: "main",
      objectId: binding.objectId,
      lineageClaimId: binding.lineageClaimId,
    },
    cause: "refused",
    refusal: "authority-refused",
    named: [],
    copy: new Uint8Array([1]),
    pausedAtMs: 1_500,
  });
  expect(await f.open(binding.currentPath)).toEqual(refused("live_paused_by_owner"));

  // Owner hiding the workspace on their phone does not hide it from the member; member hiding it does.
  f.storage.setShowOnPhone({
    userId: "owner-1",
    workspaceId: scope.workspaceId,
    showOnPhone: false,
  });
  expect(await f.open("readonly/spec.md")).toEqual(refused("read-only"));
  f.storage.setShowOnPhone({
    userId: "member-1",
    workspaceId: scope.workspaceId,
    showOnPhone: false,
  });
  expect(await f.open(binding.currentPath)).toEqual(notFound);
  expect(await f.open("readonly/spec.md")).toEqual(notFound);
});

it("invalidates pending phone member sessions on stopPhoneWorkspace, stopSession, expiry, downgrade, and deleteAccount", async () => {
  const f = await joinedPhone();
  f.ready();
  const mintOne = async (as = "member-1:phone-m1:phone") => {
    const res = await f.open(binding.currentPath, as);
    expect(res.status).toBe(200);
    const result = (res.body as { result: { status: string; session?: string } }).result;
    expect(result.status).toBe("ready");
    return result.session!;
  };

  const s1 = await mintOne();
  f.memberSessions.stopPhoneWorkspace("member-1", scope.workspaceId);
  expect(f.memberSessions.has(s1)).toBe(false);

  const s2 = await mintOne();
  f.memberSessions.stopSession("member-1", "phone-m1");
  expect(f.memberSessions.has(s2)).toBe(false);

  const s3 = await mintOne();
  f.memberSessions.deleteAccount("member-1", []);
  expect(f.memberSessions.has(s3)).toBe(false);

  const s4 = await mintOne();
  const baseNow = f.now();
  f.setNow(baseNow + 50);
  expect(f.memberSessions.has(s4)).toBe(false);
  f.setNow(baseNow);

  // Downgrading docs/ to view refuses take() even before expiry.
  const s5 = await mintOne();
  expect(
    f.storage.changeFolderRule({
      workspaceId: scope.workspaceId,
      actorUserId: "owner-1",
      change: {
        kind: "change",
        ruleId: f.docsRule.ruleId,
        revision: f.docsRule.revision,
        rule: parseAccessRule("members: view\n")!,
      },
      nowMs: 10,
    }),
  ).toMatchObject({ ok: true });
  expect(
    f.memberSessions.take({
      discriminator: s5,
      userId: "member-1",
      sessionId: "phone-m1",
      token: "member-ticket",
    }),
  ).toBeNull();
});

it("enrolls unopened Markdown pages for server-side seeding on phone open while excluding desktop owner-open and oversized notes", async () => {
  const f = await phone();
  f.revoke();
  f.seed("notes/cli-created.md", "obj-cli");
  f.seed("notes/desktop-opened.md", "obj-desk");
  f.seed("notes/huge.md", "obj-huge");
  f.raw
    .prepare(
      "UPDATE sync_relay_object_moments SET byte_length=? WHERE workspace_id=? AND object_id=?",
    )
    .run(LIVE_MARKDOWN_SEED_MAX_BYTES + 1, scope.workspaceId, "obj-huge");
  f.seed("notes/mismatched.md", "obj-mismatch");
  f.raw
    .prepare(
      "UPDATE sync_relay_object_moments SET blob_sha256=? WHERE workspace_id=? AND object_id=?",
    )
    .run("0".repeat(64), scope.workspaceId, "obj-mismatch");

  // Phone open on an unopened Markdown page enrolls it and marks it seedable.
  expect(await f.open("notes/cli-created.md")).toEqual(preparing);
  expect(f.storage.readServiceHostFeedScope(scope.workspaceId)?.seedable.has("obj-cli")).toBe(true);

  // Desktop owner-open (without allowServerSeed) enrolls it WITHOUT adding it to seedable.
  f.storage.ensureOwnedLiveDocument({
    workspaceId: scope.workspaceId,
    path: "notes/desktop-opened.md",
    intent: "owner-open",
    ownerUserId: "owner-1",
    nowMs: 2_000,
    guard() {},
  });
  expect(f.storage.readServiceHostFeedScope(scope.workspaceId)?.seedable.has("obj-desk")).toBe(
    false,
  );

  // Oversized Markdown without lineage refuses live-document-too-large and enrolls nothing.
  expect(await f.open("notes/huge.md")).toEqual(refused("live-document-too-large"));
  expect(f.storage.readServiceHostEnrollment(scope.workspaceId, "notes/huge.md")).toBeNull();

  // Mismatched blob without lineage refuses live-document-without-lineage and enrolls nothing.
  expect(await f.open("notes/mismatched.md")).toEqual(refused("live-document-without-lineage"));
  expect(f.storage.readServiceHostEnrollment(scope.workspaceId, "notes/mismatched.md")).toBeNull();

  // Stale without-lineage host block on a seedable desktop-opened page returns preparing instead of terminal refusal.
  const fBlock = await phone({
    blocked: (doc) => (doc.objectId === "obj-stale" ? "without-lineage" : undefined),
  });
  fBlock.revoke();
  fBlock.seed("notes/stale.md", "obj-stale");
  expect(await fBlock.open("notes/stale.md")).toEqual(preparing);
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
