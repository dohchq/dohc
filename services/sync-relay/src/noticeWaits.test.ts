import { afterEach, expect, it, vi } from "vitest";
import { TokenBucketLimiter } from "@dohc/service-http";
import {
  UnauthorizedError,
  type AccountSession,
  type AccountSessions,
  type ResolveAccountSession,
} from "@dohc/workspace-auth/session";
import {
  NOTICE_WAIT_MAX_MS,
  type AutomationWake,
  type NoticeTarget,
  type PostableNoticeKind,
  type RelayNotice,
  type RelayNoticePage,
} from "@dohc/workspace-contracts/relay";
import { createAccountDeletionRoute } from "./accountDeletionRoute";
import { DiscussionActivityHub } from "./discussionActivity";
import type { SyncRelayStorage } from "./storage";
import type { StorageContext } from "./storage/context";
import { noticePersonalAgentSignedIn, type PostNoticeInput } from "./storage/notices";
import {
  closeTestStorages,
  denialBytes,
  inspectDatabase,
  jsonBody,
  request,
  seedFullNoticeList,
  storagePath,
  testHandler,
  testStorage,
} from "./testing";

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await closeTestStorages();
});

const NOW = 50_000_000;
const MAX = NOTICE_WAIT_MAX_MS;
const DIARY = { reach: { workspaceId: "diary" } } as const;
const ids = (page: RelayNoticePage) => page.notices.map((notice: RelayNotice) => notice.noticeId);
const fakeTime = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });

async function relay(options: { seedFull?: boolean } = {}) {
  const storage = await testStorage();
  storage.workspaces.claim({ workspaceId: "trip", ownerUserId: "ana", createdAtMs: 1 });
  storage.workspaces.claim({ workspaceId: "diary", ownerUserId: "ana", createdAtMs: 1 });
  storage.workspaces.claim({ workspaceId: "bens", ownerUserId: "ben", createdAtMs: 1 });
  storage.setShowOnPhone({ userId: "ana", workspaceId: "diary", showOnPhone: false });
  if (options.seedFull)
    seedFullNoticeList(storage, {
      workspaceId: "trip",
      recipientUserId: "ana",
      idPrefix: "full-",
      nowMs: NOW - 2_000,
    });
  let rename: string | null = null;
  const revoked = new Set<string>();
  let checks = 0;
  let held: { at: number; reached(): void; open: Promise<void> } | null = null;
  const resolveAccountSession: ResolveAccountSession = async (incoming) => {
    const match = /^Bearer session:([\w-]+):([\w-]+)$/u.exec(
      incoming.headers.get("authorization") ?? "",
    );
    if (!match || revoked.has(match[2]!)) throw new UnauthorizedError();
    checks += 1;
    if (held !== null && checks === held.at) {
      const hold = held;
      held = null;
      hold.reached();
      await hold.open;
    }
    return {
      userId: match[1]!,
      sessionId: rename ?? match[2]!,
      expiresAtMs: Number.MAX_SAFE_INTEGER,
      clientKind: "desktop",
    } satisfies AccountSession;
  };
  const holdSession = (nth: number) => {
    let reached!: () => void, release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      reached = resolve;
    });
    held = {
      at: checks + nth,
      reached,
      open: new Promise<void>((resolve) => {
        release = resolve;
      }),
    };
    return { reached: waiting, release: () => release() };
  };
  const accountSessions: AccountSessions = {
    list: async () => [],
    revoke: async ({ sessionId }) => {
      revoked.add(sessionId);
      return Number.MAX_SAFE_INTEGER;
    },
    phoneSessionIsCurrent: async ({ sessionId }) => !revoked.has(sessionId),
    read: async () => new Map(),
  };
  const hub = new DiscussionActivityHub();
  const h = testHandler(storage, {
    resolvePhoneCapableAccountSession: resolveAccountSession,
    accountSessions,
    discussionActivity: hub,
    nowMs: () => NOW,
    accountOperationRateLimiter: new TokenBucketLimiter(10_000, 1, 16),
  });
  const read = (
    query: string,
    input: {
      userId?: string;
      session?: string;
      signal?: AbortSignal;
      headers?: Record<string, string>;
    } = {},
  ) =>
    h(
      new Request(`http://relay.test/sync/notices?${query}`, {
        headers: {
          authorization: `Bearer session:${input.userId ?? "ana"}:${input.session ?? "phone"}`,
          ...input.headers,
        },
        ...(input.signal ? { signal: input.signal } : {}),
      }),
    );
  const full = async (userId = "ana") =>
    await page(await h(request(userId, "/sync/notices?limit=200")));
  const post = (noticeId: string, overrides: Partial<PostNoticeInput> = {}) =>
    storage.postNotice({
      noticeId,
      recipientUserId: "ana",
      reach: { workspaceId: "trip" },
      kind: "mention",
      title: `Title ${noticeId}`,
      body: `Body ${noticeId}`,
      // A mention shows on the phone only where its place is confirmed: an ordinary file in Trip.
      target: { path: "inbox/today.md" },
      originInstallId: "install-a",
      senderUserId: "ana",
      senderLabel: "Ana",
      nowMs: NOW,
      ...overrides,
    });
  return {
    storage,
    hub,
    h,
    read,
    full,
    post,
    holdSession,
    signOut: () => {
      rename = "another";
    },
  };
}

async function page(response: Response): Promise<RelayNoticePage> {
  expect(response.status, await response.clone().text()).toBe(200);
  const { ok, ...rest } = (await response.json()) as RelayNoticePage & { ok: true };
  expect(ok).toBe(true);
  return rest;
}

// A read parks once its recheck of the head runs, after it registers. `parks(n)` resolves once n more have.
function parking(storage: SyncRelayStorage) {
  const head = storage.noticeHead.bind(storage);
  let checks = 0;
  let waiters: Array<{ at: number; resolve(): void }> = [];
  const heads = vi.spyOn(storage, "noticeHead").mockImplementation((userId) => {
    checks += 1;
    for (const waiter of waiters) if (checks >= waiter.at) waiter.resolve();
    waiters = waiters.filter((waiter) => checks < waiter.at);
    return head(userId);
  });
  const parks = (count: number) =>
    new Promise<void>((resolve) => {
      waiters.push({ at: checks + count, resolve });
    });
  return { heads, parks };
}

function logWriter(storage: SyncRelayStorage, workspaceId = "trip") {
  const context = storage as StorageContext;
  let originSeq = 0;
  return (opKind: string, payload: Record<string, unknown>) =>
    context.tx(() => {
      const row = context.db
        .prepare(`INSERT INTO sync_relay_log (workspace_id, origin_id, origin_seq, op_kind, payload_json, recorded_at_ms)
      VALUES (?, 'origin-test', ?, ?, ?, 1) RETURNING relay_seq`)
        .get(workspaceId, ++originSeq, opKind, JSON.stringify(payload))!;
      const relaySeq = Number(row.relay_seq);
      if (opKind === "moment.append") {
        context.db
          .prepare(`INSERT INTO sync_relay_object_moments (workspace_id, object_id, relay_seq, moment_id, version_id, path, recorded_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, 1)`)
          .run(
            workspaceId,
            String(payload.objectId),
            relaySeq,
            `moment-${relaySeq}`,
            typeof payload.versionId === "string" ? payload.versionId : "main",
            payload.path ?? null,
          );
      }
      return relaySeq;
    });
}

// Ben shares his notes with Ana by name. Without `deliver`, its share-received Notice is settled at once.
function shareNotesWithAna(storage: SyncRelayStorage, options: { deliver?: boolean } = {}): void {
  storage.createShare({
    share: {
      shareId: "share-ben",
      workspaceId: "bens",
      granterUserId: "ben",
      selectorJson: JSON.stringify({ paths: ["notes"], versionId: null }),
      createdAtMs: 1,
    },
    grant: {
      grantId: "grant-ben",
      shareId: "share-ben",
      principalKind: "user",
      principalUserId: "ana",
      principalEmail: null,
      access: "view",
      generation: 1,
      status: "active",
      createdAtMs: 1,
      revokedAtMs: null,
      parentGrantId: null,
    },
  });
  if (options.deliver) return;
  const db = inspectDatabase(storagePath(storage));
  db.prepare("DELETE FROM sync_relay_share_notice_deliveries WHERE grant_id = 'grant-ben'").run();
  db.close();
}

it("reads with scope or wait only under the account's Bearer session", async () => {
  const { storage, h, read, post } = await relay();
  post("n-1");
  expect(ids(await page(await read("scope=phone")))).toEqual(["n-1"]);
  expect(ids(await page(await read("wait=0")))).toEqual(["n-1"]);

  const missing = await denialBytes(
    await read("scope=phone", { headers: { cookie: "session=x" } }),
  );
  expect(
    await denialBytes(
      await h(
        new Request("http://relay.test/sync/notices?scope=phone", {
          headers: { authorization: "Bearer" },
        }),
      ),
    ),
  ).toBe(missing);
  expect(await denialBytes(await h(new Request("http://relay.test/sync/notices?wait=0")))).toBe(
    missing,
  );
  // A computer's actor credential and an unknown token are not account sessions.
  expect((await h(request("ana", "/sync/notices?scope=phone"))).status).toBe(401);
  expect(
    (
      await h(
        new Request("http://relay.test/sync/notices?wait=0", {
          headers: { authorization: "Bearer dohc-service-v1.x" },
        }),
      )
    ).status,
  ).toBe(401);
  const without = testHandler(storage, { nowMs: () => NOW });
  expect(
    await denialBytes(
      await without(
        new Request("http://relay.test/sync/notices?scope=phone", {
          headers: { authorization: "Bearer session:ana:phone" },
        }),
      ),
    ),
  ).toBe(missing);
  expect(ids(await page(await h(request("ana", "/sync/notices"))))).toEqual(["n-1"]);

  createAccountDeletionRoute({
    storage: storage as StorageContext,
    key: "bearer-test",
    fenceKey: "fence-test",
    invalidate() {},
    deleteRuntime: async () => {},
  }).fence("ana", "ana@example.test");
  expect(await denialBytes(await read("scope=phone"))).toBe(missing);
});

it("leaves hidden workspaces, secret targets, and wake payloads out of the phone's scope, and keeps the whole list whole", async () => {
  const { storage, read, full, post } = await relay();
  const write = logWriter(storage);
  write("moment.append", { objectId: "object-moved", path: "docs/moved.md" });
  write("moment.append", { objectId: "object-moved", path: ".env.local" });
  write("moment.append", { objectId: "object-gone", path: "docs/gone.md" });
  write("moment.append", { objectId: "object-gone", path: null });
  write("chat.thread.create", { threadId: "thread-keys", linkedPathHint: ".env" });
  write("chat.thread.create", {
    threadId: "thread-on-moved",
    linkedObjectId: "object-moved",
    linkedPathHint: "docs/moved.md",
  });
  write("chat.thread.create", {
    threadId: "thread-plain",
    linkedObjectId: "object-gone",
    linkedPathHint: "docs/gone.md",
  });
  write("chat.thread.create", { threadId: "thread-chat" });
  write("chat.thread.create", { threadId: "thread-unplaced", linkedObjectId: "object-never" });
  write("chat.thread.create", {
    threadId: "thread-unplaced-hint",
    linkedObjectId: "object-never-2",
    linkedPathHint: "docs/new.md",
  });
  shareNotesWithAna(storage);

  post("plain", { target: { path: "docs/plan.md" } });
  post("hidden-workspace", { ...DIARY, target: { path: "diary/today.md" } });
  post("secret", {
    title: "API key rotated",
    body: "The new key is in .env",
    target: { path: ".env" },
  });
  post("secret-nested", { target: { path: "config/.env.production" } });
  post("ignored", { target: { path: "docs/.DS_Store." } });
  post("moved", { title: "Moved file", target: { path: "docs/moved.md" } });
  // Classified as it normalizes: the moved file again.
  post("unnormalized", { target: { path: "docs//moved.md" } });
  post("deleted", { target: { path: "docs/gone.md" } });
  post("thread-secret", {
    title: "Keys thread",
    target: { thread: "thread-keys", message: "m-1" },
  });
  post("thread-moved", { target: { thread: "thread-on-moved" } });
  post("thread-plain", { target: { thread: "thread-plain" } });
  post("thread-chat", { target: { thread: "thread-chat" } });
  // Its create hasn't reached the relay, as when a computer's Notice outbox beats its chat sync.
  post("thread-unknown", {
    title: "Unknown thread",
    body: "KEY=from-an-agent-reply",
    target: { thread: "thread-nowhere", run: "run-1" },
  });
  post("thread-unplaced", { target: { thread: "thread-unplaced" } });
  post("thread-unplaced-hint", { target: { thread: "thread-unplaced-hint" } });
  // A message in the keys thread, named without its thread.
  post("message-only", { title: "Message in keys", target: { message: "m-1" } });
  post("through-share", { reach: { shareId: "share-ben" }, target: { path: "notes/list.md" } });
  // Through a share, only a path it admits is looked up.
  post("share-thread", { reach: { shareId: "share-ben" }, target: { thread: "thread-ben" } });
  const wake: AutomationWake = {
    automationId: "digest",
    name: "Digest",
    depth: 1,
    body: "Summarize the day",
  };
  const { noticeId: wakeId } = storage.postAutomationWake({
    workspaceId: "trip",
    ownerUserId: "ana",
    effectId: "effect-1",
    claimId: "claim-1",
    keySeed: "seed-1",
    startedAtMs: NOW,
    wake,
    senderLabel: "Digest",
    nowMs: NOW,
  });

  const response = await read("scope=phone&limit=200");
  const text = await response.clone().text();
  const phone = await page(response);
  // A wake names no Collection the relay can place, so its row stays off the phone too.
  const kept = ["plain", "deleted", "thread-plain", "thread-chat", "through-share"];
  expect(ids(phone)).toEqual(kept);
  expect(phone.notices.find((notice) => notice.noticeId === "through-share")).toMatchObject({
    workspaceId: null,
    recipientShareId: "share-ben",
  });
  // Title and body go with the row, not just its target.
  for (const left of [
    "API key rotated",
    ".env",
    "Moved file",
    "Keys thread",
    "Unknown thread",
    "KEY=",
    "Message in keys",
    "Summarize the day",
    "diary",
  ]) {
    expect(text).not.toContain(left);
  }

  const whole = await full();
  expect(whole.notices).toHaveLength(19);
  for (const left of ids(whole).filter((id) => !kept.includes(id)))
    expect(text, left).not.toContain(`"noticeId":"${left}"`);
  expect(whole.notices.find((notice) => notice.noticeId === wakeId)?.wake).toEqual(wake);
  expect(ids(whole)).toEqual(
    expect.arrayContaining(["hidden-workspace", "secret", "moved", "thread-secret"]),
  );
});

it("shows each kind on the phone only as its rule allows, and leaves out a kind it doesn't know", async () => {
  const { storage, read, full, post } = await relay();
  logWriter(storage)("chat.thread.create", { threadId: "thread-chat" });
  const automation = "collection:c1#digest";
  const placed = { path: "lists/automations.yaml", automation };
  // [noticeId, kind, target, shown on the phone]
  const cases: Array<[string, PostableNoticeKind, NoticeTarget, boolean]> = [
    ["mention-thread", "mention", { thread: "thread-chat", message: "m-1" }, true],
    ["mention-path", "mention", { path: "docs/plan.md" }, true],
    ["mention-nowhere", "mention", {}, false],
    ["agent-run-thread", "agent-run", { thread: "thread-chat", run: "run-1" }, true],
    ["agent-run-run-only", "agent-run", { run: "run-2" }, false],
    [`schedule-skipped:trip:${automation}:1000`, "schedule-skipped", placed, true],
    [`schedule-skipped:trip:${automation}:1001`, "schedule-skipped", { automation }, false],
    ["failed", "automation-failed", { ...placed, run: "claim-1" }, true],
    ["failed-hidden", "automation-failed", { path: ".env/automations.yaml", automation }, false],
    ["failed-nameless", "automation-failed", { automation, run: "claim-1" }, false],
    ["failed-blank", "automation-failed", {}, false],
    [
      "notify",
      "automation-notify",
      { path: "lists/milk.md", record: "r1", automation, run: "claim-1" },
      true,
    ],
    ["notify-nameless", "automation-notify", { automation, run: "claim-1" }, false],
    ["switched-off", "automation-switched-off", placed, true],
    ["switched-off-nameless", "automation-switched-off", { automation }, false],
  ];
  for (const [noticeId, kind, target] of cases) post(noticeId, { kind, target });
  // The relay's own kinds: a share received, and an agent's sign-in, both shown; a wake, never.
  shareNotesWithAna(storage, { deliver: true });
  noticePersonalAgentSignedIn(storage as StorageContext, {
    ownerUserId: "ana",
    workspaceId: "trip",
    connectionId: "conn-1",
    agentId: "p-nova",
    agentName: "Nova",
    nowMs: NOW,
  });
  const { noticeId: wakeId } = storage.postAutomationWake({
    workspaceId: "trip",
    ownerUserId: "ana",
    effectId: "effect-1",
    claimId: "claim-1",
    keySeed: "seed-1",
    startedAtMs: NOW,
    wake: { automationId: automation, name: "Digest", depth: 1, body: "Summarize the day" },
    senderLabel: "Digest",
    nowMs: NOW,
  });
  // A kind this relay doesn't know, as a newer relay could have stored.
  post("future");
  const db = inspectDatabase(storagePath(storage));
  db.prepare("UPDATE sync_relay_notices SET kind = 'future-kind' WHERE notice_id = 'future'").run();
  db.close();

  const response = await read("scope=phone&limit=200");
  const text = await response.clone().text();
  const phone = await page(response);
  const shown = cases.flatMap(([noticeId, , , onPhone]) => (onPhone ? [noticeId] : []));
  expect(
    phone.notices.filter((notice) => notice.kind !== "share-received").map((n) => n.noticeId),
  ).toEqual([...shown, "personal-agent-signed-in:conn-1"]);
  expect(phone.notices.filter((notice) => notice.kind === "share-received")).toHaveLength(1);
  const left = [
    ...cases.flatMap(([noticeId, , , onPhone]) => (onPhone ? [] : [noticeId])),
    wakeId,
    "future",
  ];
  for (const noticeId of left) expect(text, noticeId).not.toContain(`"noticeId":"${noticeId}"`);
  expect(ids(await full())).toEqual(expect.arrayContaining([...shown, ...left]));
});

it("never looks up a thread named through a share, even beside a path the share admits", async () => {
  const { storage, read, full, post } = await relay();
  shareNotesWithAna(storage);
  post("share-path-thread", {
    reach: { shareId: "share-ben" },
    target: { path: "notes/list.md", thread: "thread-private" },
  });
  const missing = await (await read("scope=phone")).text();
  const write = logWriter(storage, "bens");
  write("moment.append", { objectId: "object-payroll", path: "private/payroll.md" });
  write("chat.thread.create", {
    threadId: "thread-private",
    linkedObjectId: "object-payroll",
    linkedPathHint: "private/payroll.md",
  });
  const ordinary = await (await read("scope=phone")).text();
  write("moment.append", { objectId: "object-payroll", path: ".env" });
  const secret = await read("scope=phone");
  expect(await secret.clone().text()).toBe(missing);
  expect(ordinary).toBe(missing);
  expect(ids(await page(secret))).toEqual([]);
  expect(ids(await full())).toContain("share-path-thread");
});

it("shows a shared file's Notice only while the file stays in the share, whatever it became outside", async () => {
  const { storage, read, post } = await relay();
  shareNotesWithAna(storage);
  const write = logWriter(storage, "bens");
  write("moment.append", { objectId: "object-list", path: "notes/list.md" });
  post("share-file", { reach: { shareId: "share-ben" }, target: { path: "notes/list.md" } });
  write("moment.append", { objectId: "object-list", path: "notes/renamed.md" });
  expect(ids(await page(await read("scope=phone")))).toEqual(["share-file"]);
  write("moment.append", { objectId: "object-list", path: ".env" });
  const secret = await (await read("scope=phone")).text();
  write("moment.append", { objectId: "object-list", path: "private/list.md" });
  const elsewhere = await (await read("scope=phone")).text();
  write("moment.append", { objectId: "object-list", path: null });
  const deleted = await read("scope=phone");
  expect(await deleted.clone().text()).toBe(secret);
  expect(elsewhere).toBe(secret);
  expect(ids(await page(deleted))).toEqual([]);
});

const SHARED_MENTION = {
  reach: { shareId: "share-ben" },
  title: "Mentioned in Ben's notes",
  body: "Bring the packing list",
  target: { path: "notes/list.md" },
} as const;

it("starts the phone's list over without a share's Notices once the share is lost", async () => {
  const { storage, read, post } = await relay();
  shareNotesWithAna(storage, { deliver: true });
  post("kept");
  post("share-mention", SHARED_MENTION);
  const before = await page(await read("scope=phone"));
  expect(ids(before)).toEqual(expect.arrayContaining(["kept", "share-mention"]));
  const shared = before.notices.find((notice) => notice.kind === "share-received")!;
  expect(shared).toMatchObject({ removed: false, target: { share: "share-ben" } });
  expect(storage.revokeShare("share-ben", NOW)).toBe(true);

  const response = await read(`scope=phone&cursor=${before.nextCursor}`);
  const text = await response.clone().text();
  const after = await page(response);
  expect(after).toMatchObject({ replace: true, hasMore: false });
  expect(ids(after)).toEqual(["kept"]);
  for (const left of [
    "share-mention",
    SHARED_MENTION.title,
    SHARED_MENTION.body,
    shared.noticeId,
    shared.title,
  ])
    expect(text).not.toContain(left);
});

it("never names a share's secret or ignored row on the phone, before or after the share is lost", async () => {
  const { storage, read, post } = await relay();
  shareNotesWithAna(storage, { deliver: true });
  post("share-mention", SHARED_MENTION);
  // The share admits neither path, so the first read's reach check takes each target and keeps the words.
  post("payroll-env", {
    reach: { shareId: "share-ben" },
    title: "Payroll keys",
    body: "KEY=hunter2",
    target: { path: "notes/.env" },
  });
  post("vendored-dep", {
    reach: { shareId: "share-ben" },
    title: "Vendored package",
    body: "left-pad changed",
    target: { path: "notes/node_modules/left-pad.md" },
  });
  const texts: string[] = [];
  const phone = async (query: string) => {
    const response = await read(`scope=phone&${query}`);
    texts.push(await response.clone().text());
    return await page(response);
  };
  const before = await phone("");
  expect(ids(before)).toContain("share-mention");
  const caughtUp = await phone(`cursor=${before.nextCursor}`);
  expect(caughtUp).toMatchObject({ replace: false, notices: [] });
  expect(storage.revokeShare("share-ben", NOW)).toBe(true);
  const after = await phone(`cursor=${caughtUp.nextCursor}`);
  expect(after).toMatchObject({ replace: true, notices: [] });
  await phone(`cursor=${after.nextCursor}`);
  await phone("");
  expect(texts).toHaveLength(5);
  for (const text of texts) {
    for (const hidden of ["payroll-env", "Payroll keys", "hunter2", "vendored-dep", "left-pad"])
      expect(text).not.toContain(hidden);
  }
});

it("holds a caught-up read without polling and answers the next committed change, hidden or not", async () => {
  const { storage, read, post } = await relay();
  fakeTime();
  post("n-1");
  const { heads, parks } = parking(storage);
  const reads = vi.spyOn(storage, "readNoticeChanges");
  let parked = parks(1);
  let held = read(`scope=phone&cursor=1&wait=${MAX}`);
  await parked;
  const asked = [heads.mock.calls.length, reads.mock.calls.length];
  vi.advanceTimersByTime(MAX - 1);
  expect([heads.mock.calls.length, reads.mock.calls.length], "an idle read runs no query").toEqual(
    asked,
  );
  post("n-2");
  expect(ids(await page(await held))).toEqual(["n-2"]);

  // A change the phone's scope leaves out still answers, with the cursor past it.
  parked = parks(1);
  held = read(`scope=phone&cursor=2&wait=${MAX}`);
  await parked;
  post("hidden", DIARY);
  expect(await page(await held)).toMatchObject({
    notices: [],
    hasMore: false,
    replace: false,
    nextCursor: "3",
  });

  // Show on phone is read when the read wakes, not when it began.
  parked = parks(1);
  held = read(`scope=phone&cursor=3&wait=${MAX}`);
  await parked;
  storage.setShowOnPhone({ userId: "ana", workspaceId: "trip", showOnPhone: false });
  post("now-hidden");
  expect(await page(await held)).toMatchObject({ notices: [], nextCursor: "4" });
});

it("wakes only its own account, and another account's same notice ID stays apart", async () => {
  const { storage, hub, h, read, post, full } = await relay();
  fakeTime();
  post("same");
  post("same", { recipientUserId: "ben", senderUserId: "ben", reach: { workspaceId: "bens" } });
  const { parks } = parking(storage);
  const parked = parks(1);
  const held = read(`scope=phone&cursor=1&wait=${MAX}`);
  await parked;
  // Watched only from here: the setup posts' own notification, ana's included, ran before her read parked.
  const wakes = vi.spyOn(hub, "wake");
  post("other", { recipientUserId: "ben", senderUserId: "ben", reach: { workspaceId: "bens" } });
  const marked = await h(
    request(
      "ben",
      "/sync/notices/marks",
      jsonBody({ marks: [{ noticeId: "same", mark: "read" }] }),
    ),
  );
  expect(marked.status).toBe(200);
  await Promise.resolve();
  expect([...new Set(wakes.mock.calls.map(([group]) => group))], "only ben's group wakes").toEqual([
    "notices:ben",
  ]);
  vi.advanceTimersByTime(MAX);
  expect(await page(await held)).toMatchObject({ notices: [], nextCursor: "1" });
  expect((await full()).notices.find((notice) => notice.noticeId === "same")?.readAtMs).toBeNull();
});

it("checks the sign-in again after a wait: a changed, revoked, or deleted account gets no page", async () => {
  const { storage, h, read, post, signOut } = await relay();
  fakeTime();
  post("n-1");
  const { parks } = parking(storage);

  // Revoked through the account's own route, from another of its sign-ins.
  let parked = parks(1);
  let held = read(`cursor=1&wait=${MAX}`, { session: "phone" });
  await parked;
  const revoked = await h(
    new Request("http://relay.test/sync/account/sessions/phone/revoke", {
      method: "POST",
      headers: { authorization: "Bearer session:ana:laptop" },
    }),
  );
  expect(revoked.status).toBe(200);
  expect((await held).status).toBe(401);

  // A deleted account's reads end when its deletion invalidates them.
  parked = parks(1);
  held = read(`cursor=1&wait=${MAX}`, { session: "tablet" });
  await parked;
  createAccountDeletionRoute({
    storage: storage as StorageContext,
    key: "bearer-test",
    fenceKey: "fence-test",
    invalidate() {},
    deleteRuntime: async () => {},
  }).fence("ana", "ana@example.test");
  h.deleteAccount("ana", [], []);
  expect(await denialBytes(await held)).toContain("404");

  // A sign-in that changed while the read waited gets no answer.
  post("b-1", { recipientUserId: "ben", senderUserId: "ben", reach: { workspaceId: "bens" } });
  parked = parks(1);
  held = read(`cursor=1&wait=${MAX}`, { userId: "ben", session: "mac" });
  await parked;
  signOut();
  post("b-2", { recipientUserId: "ben", senderUserId: "ben", reach: { workspaceId: "bens" } });
  expect((await held).status).toBe(404);
});
