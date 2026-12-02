import { generateKeyPairSync } from "node:crypto";
import { createServer, type Http2Server, type IncomingHttpHeaders } from "node:http2";
import type { AddressInfo } from "node:net";
import { AGENT_CHANNEL_WIRE_ID } from "@dohc/security-contract/chat-wire-ids";
import {
  UnauthorizedError,
  type AccountSession,
  type AccountSessions,
  type ResolveAccountSession,
  type SessionKind,
} from "@dohc/workspace-auth/session";
import {
  DEFAULT_PUSH_NOTIFICATION_PREFERENCES,
  PUSH_PAUSE_MAX_MS,
  PUSH_PAUSE_MIN_MS,
} from "@dohc/workspace-contracts/push-subscriptions";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApnsClient, type ApnsClient } from "./apnsClient";
import { readApnsConfig } from "./pushConfig";
import { createPushSender } from "./pushSender";
import { fenceAccount, initializeAccountDeletion } from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import {
  chatChannelCreate,
  chatMessageAppend,
  chatThreadCreate,
  closeTestStorage,
  closeTestStorages,
  denialBytes,
  inspectDatabase,
  reopenTestStorage,
  sequenced,
  storagePath,
  testHandler,
  testStorage,
  type ChatOp,
} from "./testing";

const TOPIC = "com.example.phone";
const DELETION_KEY = "account-deletion-key-at-least-32-bytes";
const PEM = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();
const apnsConfig = readApnsConfig(
  {
    DOHC_RELAY_APNS_TOPIC: TOPIC,
    DOHC_RELAY_APNS_ENVIRONMENTS: "sandbox,production",
    DOHC_RELAY_APNS_KEY_FILE: "/run/secrets/apns-key.p8",
    DOHC_RELAY_APNS_KEY_ID: "KEY1234567",
    DOHC_RELAY_APNS_TEAM_ID: "TEAM123456",
  },
  () => PEM,
)!;
const token = (n: number) => n.toString(16).padStart(2, "0").repeat(32);

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await closeTestStorages();
});

async function routeRelay(options: { apns?: boolean; nowMs?: () => number } = {}) {
  const storage = (await testStorage({ apnsConfigured: options.apns ?? true })) as StorageContext;
  const sessions = new Map<string, AccountSession>();
  const nowMs = options.nowMs ?? (() => 100_000);
  const signIn = (
    credential: string,
    userId: string,
    clientKind: SessionKind = "phone",
    expiresAtMs = 10_000_000,
  ) =>
    sessions.set(credential, {
      userId,
      sessionId: `session-${credential}`,
      expiresAtMs,
      clientKind,
    });
  const resolve: ResolveAccountSession = async (request) => {
    const credential = /^Bearer (\S+)$/u.exec(request.headers.get("authorization") ?? "")?.[1];
    const session = credential === undefined ? undefined : sessions.get(credential);
    if (!session) throw new UnauthorizedError();
    return session;
  };
  const accountSessions: AccountSessions = {
    list: async (userId) =>
      [...sessions.values()]
        .filter((s) => s.userId === userId)
        .map(({ sessionId }) => ({ sessionId, createdAtMs: 0, userAgent: null })),
    revoke: async ({ userId, sessionId }) => {
      const target = [...sessions].find(
        ([, s]) => s.userId === userId && s.sessionId === sessionId,
      );
      if (!target) return null;
      sessions.delete(target[0]);
      return target[1].expiresAtMs;
    },
    phoneSessionIsCurrent: async ({ userId, sessionId }) =>
      [...sessions.values()].some(
        (s) => s.userId === userId && s.sessionId === sessionId && s.clientKind === "phone",
      ),
    read: async () => new Map(),
  };
  const h = testHandler(storage, {
    resolvePhoneCapableAccountSession: resolve,
    accountSessions,
    nowMs,
    ...(options.apns === false ? {} : { apnsConfig }),
  });
  storage.claimWorkspace({ workspaceId: "ws-ana", ownerUserId: "ana", createdAtMs: 1 });
  storage.claimWorkspace({ workspaceId: "ws-ben", ownerUserId: "ben", createdAtMs: 1 });

  const call = (
    path: string,
    credential: string | null,
    method: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    h(
      new Request(`http://relay.test${path}`, {
        method,
        headers: {
          ...(credential === null ? {} : { authorization: `Bearer ${credential}` }),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );

  return {
    storage,
    h,
    signIn,
    call,
    getPrefs: (cred: string | null, headers?: Record<string, string>) =>
      call("/sync/push/devices/preferences", cred, "GET", undefined, headers),
    patchPrefs: (cred: string | null, body: unknown, headers?: Record<string, string>) =>
      call("/sync/push/devices/preferences", cred, "PATCH", body, headers),
    putDevice: (cred: string, value = token(1)) =>
      call("/sync/push/devices", cred, "PUT", { token: value, environment: "sandbox" }),
    deleteDevice: (cred: string, generation: number) =>
      call("/sync/push/devices", cred, "DELETE", { generation }),
  };
}

async function deliveryFixture(nowRef: { ms: number }) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(nowRef.ms);
  const storage = (await testStorage({
    apnsConfigured: true,
    pushConfigured: true,
  })) as StorageContext;
  const requests: Array<{ headers: IncomingHttpHeaders; body: string }> = [];
  const server: Http2Server = createServer();
  server.on("stream", (stream, headers) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.on("end", () => {
      requests.push({ headers, body: Buffer.concat(chunks).toString() });
      stream.respond({ ":status": 200 });
      stream.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const append = (workspaceId: string, ops: ChatOp[], originId: string) =>
    storage.appendLogBatch({
      workspaceId,
      originId,
      ops: sequenced(ops, storage.maxOriginSeq(workspaceId, originId) + 1).map(
        ({ payload, ...op }) => ({ ...op, payloadJson: JSON.stringify(payload) }),
      ),
    });

  for (const workspaceId of ["ws-1", "ws-2"]) {
    storage.claimWorkspace({ workspaceId, ownerUserId: "owner", createdAtMs: 1 });
    append(
      workspaceId,
      [
        chatChannelCreate("team", {
          kind: "channel",
          name: "Secret Project",
          type: "both",
          folderPath: "team",
        }),
        chatChannelCreate("direct", { kind: "dm", name: "Alice" }),
        chatChannelCreate(AGENT_CHANNEL_WIRE_ID, { kind: "agent", name: "Claude" }),
        chatThreadCreate("team-thread", "team"),
        chatThreadCreate("dm-thread", "direct"),
        chatThreadCreate("agent-thread", AGENT_CHANNEL_WIRE_ID),
      ],
      "owner",
    );
  }
  const generation = storage.bindPushDevice({
    userId: "owner",
    sessionId: "owner-phone",
    sessionExpiresAtMs: nowRef.ms + 100_000_000,
    token: token(1),
    environment: "sandbox",
    topic: TOPIC,
    accountName: "Kim",
    nowMs: nowRef.ms,
  }).generation;

  const clients: ApnsClient[] = [];
  const sender = (overrides: Partial<Parameters<typeof createPushSender>[0]> = {}) => {
    const apns = createApnsClient(apnsConfig, {
      origins: { sandbox: origin },
      now: () => nowRef.ms,
    });
    clients.push(apns);
    return createPushSender({
      storage,
      config: undefined,
      apns,
      lookupAccountName: () => "Alice Secret",
      sessionIsValid: async () => true,
      now: () => nowRef.ms,
      ...overrides,
    });
  };
  cleanups.push(async () => {
    await Promise.all(clients.map((c) => c.close()));
  });

  return {
    storage,
    requests,
    generation,
    sender,
    say(workspaceId: string, author: string, messageId: string, threadId: string, body: string) {
      append(
        workspaceId,
        [chatMessageAppend(messageId, threadId, body, { authorUserId: author })],
        author,
      );
    },
    agent(workspaceId: string, messageId: string, threadId: string, body = "Agent secret answer") {
      append(
        workspaceId,
        [
          chatMessageAppend(messageId, threadId, body, {
            authorUserId: "owner",
            authorKind: "agent",
            authorDisplayName: "Claude",
          }),
        ],
        "owner-agent",
      );
    },
    notice(workspaceId: string, messageId: string, threadId: string, nowMs = nowRef.ms) {
      storage.postNotice({
        noticeId: `agent-run:${workspaceId}:run-42`,
        recipientUserId: "owner",
        reach: { workspaceId },
        kind: "agent-run",
        title: "Your agent finished",
        body: "",
        target: { thread: threadId, message: messageId },
        originInstallId: "install-a",
        senderUserId: "owner",
        senderLabel: "Claude",
        nowMs,
      });
    },
    phoneRows: () =>
      storage.db
        .prepare(
          "SELECT message_id, reason, state, notice_id FROM sync_relay_push_deliveries WHERE installation_id IS NULL ORDER BY rowid",
        )
        .all(),
  };
}

describe("phone notification preferences routes & storage", () => {
  it("enforces phone-only Bearer auth, validates inputs strictly, and stays opaque on unowned workspaces", async () => {
    let now = 100_000;
    const f = await routeRelay({ nowMs: () => now });
    f.signIn("ana-phone", "ana", "phone");
    f.signIn("ana-desktop", "ana", "desktop");
    f.signIn("ana-browser", "ana", "browser");

    const missing = await denialBytes(await f.getPrefs(null));
    for (const cred of ["ana-desktop", "ana-browser"]) {
      expect(await denialBytes(await f.getPrefs(cred))).toBe(missing);
      expect(await denialBytes(await f.patchPrefs(cred, { sound: false }))).toBe(missing);
    }
    expect(await denialBytes(await f.getPrefs("ana-phone", { cookie: "session=ana" }))).toBe(
      missing,
    );
    expect((await f.getPrefs("unknown")).status).toBe(401);
    expect((await f.call("/sync/push/devices/preferences", "ana-phone", "POST", {})).status).toBe(
      405,
    );

    const initial = await f.getPrefs("ana-phone");
    expect(initial.status).toBe(200);
    expect(initial.headers.get("cache-control")).toBe("private, no-store");
    expect(await initial.json()).toEqual({
      ok: true,
      available: true,
      preferences: DEFAULT_PUSH_NOTIFICATION_PREFERENCES,
      serverNowMs: 100_000,
    });

    for (const bad of [
      {},
      { extra: true },
      { categories: {} },
      { categories: { unknown: false } },
      { categories: { mention: "yes" } },
      { showPreviews: 1 },
      { sound: null },
      { pauseForMs: PUSH_PAUSE_MIN_MS - 1 },
      { pauseForMs: PUSH_PAUSE_MAX_MS + 1 },
      { quietHours: { startMinute: 480, endMinute: 480, timeZone: "UTC" } },
      { quietHours: { startMinute: 1320, endMinute: 480, timeZone: "+08:00" } },
      { quietHours: { startMinute: 1320, endMinute: 480, timeZone: "Mars/Olympus" } },
      { workspaceMute: { workspaceId: "", muted: true } },
      { workspaceMute: { workspaceId: "ws-ana" } },
    ]) {
      expect((await f.patchPrefs("ana-phone", bad)).status, JSON.stringify(bad)).toBe(400);
    }

    // Unowned workspace and malformed workspace ID both give opaque 404.
    expect(
      await denialBytes(
        await f.patchPrefs("ana-phone", { workspaceMute: { workspaceId: "ws-ben", muted: true } }),
      ),
    ).toBe(missing);
    expect(
      await denialBytes(
        await f.patchPrefs("ana-phone", {
          workspaceMute: { workspaceId: "../bad", muted: true },
        }),
      ),
    ).toBe(missing);

    // Owned workspace mute works even before any row exists in sync_relay_phone_alert_preferences.
    const muted = await f.patchPrefs("ana-phone", {
      workspaceMute: { workspaceId: "ws-ana", muted: true },
    });
    expect(muted.status).toBe(200);
    expect(await muted.json()).toEqual({
      ok: true,
      available: true,
      preferences: { ...DEFAULT_PUSH_NOTIFICATION_PREFERENCES, mutedWorkspaceIds: ["ws-ana"] },
      serverNowMs: 100_000,
    });

    // Mute survives toggling Show on phone off and back on.
    f.storage.setShowOnPhone({ userId: "ana", workspaceId: "ws-ana", showOnPhone: false });
    expect(
      (
        (await (await f.getPrefs("ana-phone")).json()) as {
          preferences: { mutedWorkspaceIds: string[] };
        }
      ).preferences.mutedWorkspaceIds,
    ).toEqual(["ws-ana"]);
    f.storage.setShowOnPhone({ userId: "ana", workspaceId: "ws-ana", showOnPhone: true });
    expect(
      (
        (await (await f.getPrefs("ana-phone")).json()) as {
          preferences: { mutedWorkspaceIds: string[] };
        }
      ).preferences.mutedWorkspaceIds,
    ).toEqual(["ws-ana"]);

    // Pause computes pausedUntilMs from server clock and clears once expired.
    const paused = await f.patchPrefs("ana-phone", { pauseForMs: 30 * 60_000 });
    expect(await paused.json()).toMatchObject({
      preferences: { pausedUntilMs: now + 30 * 60_000 },
    });
    now += 30 * 60_000;
    expect(await (await f.getPrefs("ana-phone")).json()).toMatchObject({
      preferences: { pausedUntilMs: null },
    });
  });

  it("returns available:false and 409 without APNs, and preserves preferences across token rotation, delete, and re-sign-in", async () => {
    const off = await routeRelay({ apns: false });
    off.signIn("ana-phone", "ana");
    expect(await (await off.getPrefs("ana-phone")).json()).toEqual({ ok: true, available: false });
    expect((await off.patchPrefs("ana-phone", { sound: false })).status).toBe(409);

    const f = await routeRelay();
    f.signIn("ana-phone-1", "ana");
    f.signIn("ana-phone-2", "ana");
    await f.patchPrefs("ana-phone-1", {
      categories: { reply: false },
      showPreviews: false,
      sound: false,
      quietHours: { startMinute: 22 * 60, endMinute: 8 * 60, timeZone: "Asia/Singapore" },
      workspaceMute: { workspaceId: "ws-ana", muted: true },
    });
    const g1 = (
      (await (await f.putDevice("ana-phone-1", token(1))).json()) as { generation: number }
    ).generation;
    const g2 = (
      (await (await f.putDevice("ana-phone-1", token(2))).json()) as { generation: number }
    ).generation;
    expect(g2).toBeGreaterThan(g1);
    await f.deleteDevice("ana-phone-1", g2);

    expect(await (await f.getPrefs("ana-phone-2")).json()).toEqual({
      ok: true,
      available: true,
      preferences: {
        categories: { mention: true, dm: true, reply: false, agent: true },
        showPreviews: false,
        sound: false,
        pausedUntilMs: null,
        quietHours: { startMinute: 22 * 60, endMinute: 8 * 60, timeZone: "Asia/Singapore" },
        mutedWorkspaceIds: ["ws-ana"],
      },
      serverNowMs: 100_000,
    });
  });

  it("refuses revoked sessions, purges on account deletion, and upgrades pre-change databases cleanly", async () => {
    const f = await routeRelay();
    f.signIn("ana-phone", "ana");
    await f.patchPrefs("ana-phone", {
      sound: false,
      workspaceMute: { workspaceId: "ws-ana", muted: true },
    });
    f.storage.fencePushSession({
      userId: "ana",
      sessionId: "session-ana-phone",
      attemptId: "a1",
      expiresAtMs: 500_000,
    });
    expect((await f.patchPrefs("ana-phone", { sound: true })).status).toBe(404);

    initializeAccountDeletion(f.storage, DELETION_KEY);
    fenceAccount(f.storage, DELETION_KEY, "ana", "ana@dohc.test");
    expect(f.storage.db.prepare("SELECT * FROM sync_relay_phone_alert_preferences").all()).toEqual(
      [],
    );
    expect(f.storage.db.prepare("SELECT * FROM sync_relay_phone_muted_workspaces").all()).toEqual(
      [],
    );

    // Simulate pre-change DB upgrade and reopen.
    const path = storagePath(f.storage);
    await f.signIn("ben-phone", "ben");
    await f.putDevice("ben-phone", token(9));
    closeTestStorage(f.storage);
    const db = inspectDatabase(path, { foreignKeys: true });
    db.exec(`DROP TABLE sync_relay_phone_alert_preferences;
      DROP TABLE sync_relay_phone_muted_workspaces;
      DELETE FROM sync_relay_migrations WHERE migration_id = 'push-device-preferences-v1';`);
    db.close();
    const reopened = reopenTestStorage(path);
    expect(
      reopened.readPushDevice({ userId: "ben", sessionId: "session-ben-phone", nowMs: 100_000 }),
    ).not.toBeNull();
    expect(reopened.readPushNotificationPreferences("ben", 100_000)).toEqual(
      DEFAULT_PUSH_NOTIFICATION_PREFERENCES,
    );
    closeTestStorage(reopened);
    expect(reopenTestStorage(path).readPushNotificationPreferences("ben", 100_000)).toEqual(
      DEFAULT_PUSH_NOTIFICATION_PREFERENCES,
    );
  });
});

describe("phone notification preferences enforcement", () => {
  it("hides sender, place, message text, and noticeId when showPreviews is off, and omits aps.sound when sound is off", async () => {
    const nowRef = { ms: Date.UTC(2026, 5, 15, 10, 0) };
    const f = await deliveryFixture(nowRef);
    f.storage.updatePushNotificationPreferences({
      userId: "owner",
      sessionId: "owner-phone",
      patch: { showPreviews: false, sound: false },
      nowMs: nowRef.ms,
    });
    f.say("ws-1", "alice", "m-mention", "team-thread", "@Kim top secret passcode 9912");
    f.agent("ws-1", "m-agent", "agent-thread", "Confidential report attached");
    f.notice("ws-1", "m-agent", "agent-thread", nowRef.ms);

    const lookupAccountName = vi.fn(() => "Alice Secret");
    const sender = f.sender({ lookupAccountName });
    expect(await sender.runOnce()).toBe(true);
    expect(await sender.runOnce()).toBe(true);
    await sender.close();

    expect(lookupAccountName).not.toHaveBeenCalled();
    expect(f.requests).toHaveLength(2);
    for (const req of f.requests) {
      expect(req.body).not.toContain("Alice");
      expect(req.body).not.toContain("Secret Project");
      expect(req.body).not.toContain("9912");
      expect(req.body).not.toContain("Confidential");
      expect(req.body).not.toContain("noticeId");
      expect(req.body).not.toContain("run-42");
    }
    const [mentionPayload, agentPayload] = f.requests.map(
      (r) => JSON.parse(r.body) as { aps: Record<string, unknown>; noticeId?: string },
    );
    expect(mentionPayload!.aps).toEqual({
      alert: { title: "dohc", body: "New mention" },
      "thread-id": expect.any(String),
    });
    expect("sound" in mentionPayload!.aps).toBe(false);
    expect(agentPayload!.aps).toEqual({
      alert: { title: "dohc", body: "New agent answer" },
      "thread-id": expect.any(String),
    });
    expect(agentPayload!.noticeId).toBeUndefined();
  });

  it("fails closed when showPreviews turns off during session validation", async () => {
    const nowRef = { ms: Date.UTC(2026, 5, 15, 10, 0) };
    const f = await deliveryFixture(nowRef);
    f.say("ws-1", "alice", "m-mid", "team-thread", "@Kim do not leak this text");
    const sender = f.sender({
      async sessionIsValid() {
        f.storage.updatePushNotificationPreferences({
          userId: "owner",
          sessionId: "owner-phone",
          patch: { showPreviews: false },
          nowMs: nowRef.ms,
        });
        return true;
      },
    });
    await sender.runOnce();
    await sender.close();
    expect(f.requests).toHaveLength(1);
    const body = f.requests[0]!.body;
    expect(body).not.toContain("do not leak");
    expect(body).not.toContain("Alice");
    expect(body).not.toContain("Secret Project");
    expect(JSON.parse(body).aps.alert).toEqual({ title: "dohc", body: "New mention" });
  });

  it("silences own-agent answers in agent chat and Group threads regardless of owner participation or Notice order", async () => {
    const nowRef = { ms: Date.UTC(2026, 5, 15, 10, 0) };
    const f = await deliveryFixture(nowRef);
    // Owner participates in both agent-thread and team-thread first.
    f.say("ws-1", "owner", "q1", "agent-thread", "Fix the bug");
    f.say("ws-1", "owner", "q2", "team-thread", "Can agent summarize?");
    f.storage.updatePushNotificationPreferences({
      userId: "owner",
      sessionId: "owner-phone",
      patch: { categories: { agent: false, reply: true } },
      nowMs: nowRef.ms,
    });

    // Agent replies in agent-thread (message only).
    f.agent("ws-1", "a1", "agent-thread", "Done");
    // Agent replies in team-thread: message before Notice.
    f.agent("ws-1", "a2", "team-thread", "Summary");
    f.notice("ws-1", "a2", "team-thread", nowRef.ms);
    // Agent replies in team-thread: Notice before message.
    f.notice("ws-1", "a3", "team-thread", nowRef.ms);
    f.agent("ws-1", "a3", "team-thread", "Follow-up summary");
    // Own-agent message mentioning @Kim stays in the agent category in both arrival orders.
    f.agent("ws-1", "a4", "team-thread", "@Kim check this");
    f.notice("ws-1", "a4", "team-thread", nowRef.ms);
    f.notice("ws-1", "a5", "team-thread", nowRef.ms);
    f.agent("ws-1", "a5", "team-thread", "@Kim also check this");

    expect(f.phoneRows()).toEqual([]);

    // Human reply in team-thread still alerts because reply is on.
    f.say("ws-1", "alice", "h1", "team-thread", "Looks good");
    expect(f.phoneRows()).toEqual([expect.objectContaining({ message_id: "h1", reason: "reply" })]);

    // With agent alerts on and previews off, an own-agent @mention sends "New agent answer"
    // whether the sender runs before the Notice or the Notice arrives first.
    f.storage.updatePushNotificationPreferences({
      userId: "owner",
      sessionId: "owner-phone",
      patch: { categories: { agent: true, reply: false }, showPreviews: false },
      nowMs: nowRef.ms,
    });
    f.agent("ws-1", "a6", "team-thread", "@Kim before notice");
    const sender = f.sender();
    expect(await sender.runOnce()).toBe(true);
    f.notice("ws-1", "a7", "team-thread", nowRef.ms);
    f.agent("ws-1", "a7", "team-thread", "@Kim after notice");
    expect(await sender.runOnce()).toBe(true);
    await sender.close();
    expect(
      f.requests.map(
        (r) => (JSON.parse(r.body) as { aps: { alert: { body: string } } }).aps.alert.body,
      ),
    ).toEqual(["New agent answer", "New agent answer"]);
  });

  it("enforces workspace mute, pause with lease invalidation across brief resume, and quiet hours including Notice-after-window", async () => {
    // 2026-06-15 10:00Z = 18:00 Asia/Singapore (not quiet)
    const nowRef = { ms: Date.UTC(2026, 5, 15, 10, 0) };
    const f = await deliveryFixture(nowRef);

    // Mute ws-1; ws-2 still sends.
    f.storage.updatePushNotificationPreferences({
      userId: "owner",
      sessionId: "owner-phone",
      patch: { workspaceMute: { workspaceId: "ws-1", muted: true } },
      nowMs: nowRef.ms,
    });
    f.say("ws-1", "alice", "muted-ws", "team-thread", "@Kim hi");
    f.say("ws-2", "alice", "live-ws", "team-thread", "@Kim hi");
    expect(f.phoneRows()).toEqual([expect.objectContaining({ message_id: "live-ws" })]);

    // Pause then immediately resume while delivery is leased in sessionIsValid -> still dropped!
    const sender = f.sender({
      async sessionIsValid() {
        f.storage.updatePushNotificationPreferences({
          userId: "owner",
          sessionId: "owner-phone",
          patch: { pauseForMs: 30 * 60_000 },
          nowMs: nowRef.ms,
        });
        f.storage.updatePushNotificationPreferences({
          userId: "owner",
          sessionId: "owner-phone",
          patch: { pauseForMs: null },
          nowMs: nowRef.ms,
        });
        return true;
      },
    });
    await sender.runOnce();
    expect(f.requests).toEqual([]);
    expect(f.phoneRows()).toEqual([
      expect.objectContaining({ message_id: "live-ws", state: "dropped" }),
    ]);

    // Pause for 1 minute; agent answer arrives 30s in, Notice arrives 1s after expiry -> still suppressed!
    f.storage.updatePushNotificationPreferences({
      userId: "owner",
      sessionId: "owner-phone",
      patch: { pauseForMs: 60_000 },
      nowMs: nowRef.ms,
    });
    nowRef.ms += 30_000;
    vi.setSystemTime(nowRef.ms);
    f.agent("ws-2", "paused-agent", "team-thread", "Finished mid-pause");
    nowRef.ms += 31_000;
    vi.setSystemTime(nowRef.ms);
    f.notice("ws-2", "paused-agent", "team-thread", nowRef.ms);
    expect(f.phoneRows().filter((r) => r.message_id === "paused-agent")).toEqual([]);

    // Quiet hours 22:00..08:00 Asia/Singapore.
    // Message arrives at 23:55Z = 07:55 SGT (inside quiet hours).
    nowRef.ms = Date.UTC(2026, 5, 15, 23, 55);
    vi.setSystemTime(nowRef.ms);
    f.storage.updatePushNotificationPreferences({
      userId: "owner",
      sessionId: "owner-phone",
      patch: {
        quietHours: { startMinute: 22 * 60, endMinute: 8 * 60, timeZone: "Asia/Singapore" },
      },
      nowMs: nowRef.ms,
    });
    f.agent("ws-2", "quiet-agent", "team-thread", "Finished at 7:55am");
    // Notice arrives at 00:05Z = 08:05 SGT (after quiet hours end) -> still suppressed because arrival was during quiet hours!
    nowRef.ms = Date.UTC(2026, 5, 16, 0, 5);
    vi.setSystemTime(nowRef.ms);
    f.notice("ws-2", "quiet-agent", "team-thread", nowRef.ms);
    expect(f.phoneRows().filter((r) => r.message_id === "quiet-agent")).toEqual([]);

    // New message after 08:00 SGT sends normally.
    f.say("ws-2", "alice", "morning", "dm-thread", "Good morning");
    const sender2 = f.sender();
    expect(await sender2.runOnce()).toBe(true);
    await sender2.close();
    await sender.close();
    expect(f.requests).toHaveLength(1);
    expect(JSON.parse(f.requests[0]!.body)).toMatchObject({ messageId: "morning" });
  });
});
