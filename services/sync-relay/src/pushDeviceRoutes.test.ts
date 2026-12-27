import { afterEach, describe, expect, it } from "vitest";
import type { AccountSessions } from "@dohc/workspace-auth/session";
import { bearerSessions, pushCall, testApnsConfig, TOPIC } from "./testing/push";
import { fenceAccount, initializeAccountDeletion } from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import { PUSH_SCHEMA } from "./storage/pushSchema";
import {
  claimWorkspace,
  closeTestStorage,
  closeTestStorages,
  denialBytes,
  inspect,
  inspectDatabase,
  reopenTestStorage,
  storagePath,
  testHandler,
  testStorage,
} from "./testing";

afterEach(closeTestStorages);

const token = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
const DELETION_KEY = "account-deletion-key-at-least-32-bytes";

async function relay(environments = "sandbox,production") {
  const storage = (await testStorage()) as StorageContext;
  const { sessions, signIn, resolve } = bearerSessions(1_000_000);
  const accountSessions: AccountSessions = {
    list: async (userId) =>
      [...sessions.values()]
        .filter((session) => session.userId === userId)
        .map(({ sessionId }) => ({
          sessionId,
          createdAtMs: 0,
          userAgent: null,
          clientKind: "phone" as const,
        })),
    revoke: async ({ userId, callerSessionId, sessionId }) => {
      const own = [...sessions].filter(([, session]) => session.userId === userId);
      const target = own.find(([, session]) => session.sessionId === sessionId);
      const caller = own.some(([, session]) => session.sessionId === callerSessionId);
      if (!target || !caller) return null;
      sessions.delete(target[0]);
      return target[1].expiresAtMs;
    },
    phoneSessionIsCurrent: async ({ userId, sessionId }) =>
      [...sessions.values()].some(
        (session) =>
          session.userId === userId &&
          session.sessionId === sessionId &&
          session.clientKind === "phone",
      ),
    read: async (sessionIds) =>
      new Map(
        [...sessions.values()]
          .filter((session) => sessionIds.includes(session.sessionId))
          .map(({ sessionId, userId, expiresAtMs, clientKind }) => [
            sessionId,
            { userId, expiresAtMs, clientKind },
          ]),
      ),
  };
  const h = testHandler(storage, {
    resolvePhoneCapableAccountSession: resolve,
    accountSessions,
    apnsConfig: testApnsConfig(environments),
  });
  await claimWorkspace(h, "ana", "trip");
  const call = pushCall.bind(null, h, "/sync/push/devices");
  return {
    storage,
    signIn,
    call,
    revoke: (credential: string, sessionId: string) =>
      h(
        new Request(`http://relay.test/sync/account/sessions/${sessionId}/revoke`, {
          method: "POST",
          headers: { authorization: `Bearer ${credential}` },
        }),
      ),
    revokedSessions: () =>
      storage.db
        .prepare("SELECT session_id, expires_at_ms FROM sync_relay_push_revoked_sessions")
        .all(),
    put: (credential: string, value = token(1), environment = "sandbox") =>
      call(credential, "PUT", { token: value, environment }),
    remove: (credential: string, generation: unknown) => call(credential, "DELETE", { generation }),
    bindings: () =>
      storage.db
        .prepare(`SELECT account_user_id AS userId, session_id AS sessionId, apns_token AS token,
          generation FROM sync_relay_push_subscriptions WHERE kind = 'apns' ORDER BY generation`)
        .all(),
    // A queued alert for that binding, as the sender will claim it.
    queue: (generation: number, userId: string) =>
      storage.db
        .prepare(`INSERT INTO sync_relay_push_deliveries (delivery_id, workspace_id, thread_id, message_id,
          relay_seq, account_user_id, installation_id, generation, reason, state, attempts, created_at_ms,
          expires_at_ms, available_at_ms) VALUES (?, 'trip', 'thread', 'message', 1, ?, 'phone', ?,
          'mention', 'pending', 0, 2000, 900000, 2000)`)
        .run(`delivery-${generation}`, userId, generation),
    queued: () =>
      storage.db
        .prepare("SELECT generation FROM sync_relay_push_deliveries ORDER BY generation")
        .all()
        .map((row) => Number(row.generation)),
  };
}

const generationOf = async (response: Response) =>
  Number(((await response.json()) as { generation: number }).generation);

describe("a phone's alert binding", () => {
  it("answers only a phone's Bearer session", async () => {
    const f = await relay();
    f.signIn("ana-phone", "ana");
    f.signIn("ana-desktop", "ana", "desktop");
    f.signIn("ana-browser", "ana", "browser");
    const missing = await denialBytes(await f.call(null, "GET"));
    for (const credential of ["ana-desktop", "ana-browser"]) {
      expect(await denialBytes(await f.call(credential, "GET"))).toBe(missing);
      expect(await denialBytes(await f.put(credential))).toBe(missing);
      expect(await denialBytes(await f.remove(credential, 1))).toBe(missing);
    }
    const cookie = { cookie: "session=ana" };
    expect(await denialBytes(await f.call("ana-phone", "GET", undefined, cookie))).toBe(missing);
    expect(await denialBytes(await f.call(null, "GET", undefined, cookie))).toBe(missing);
    expect(
      await denialBytes(
        await f.call("ana-phone", "PUT", { token: token(1), environment: "sandbox" }, cookie),
      ),
    ).toBe(missing);
    expect((await f.call("nobody", "GET")).status).toBe(401);
    expect(f.bindings()).toEqual([]);

    const off = await f.call("ana-phone", "GET");
    expect(off.headers.get("cache-control")).toBe("private, no-store");
    expect(await off.json()).toEqual({
      ok: true,
      available: true,
      enabled: false,
      generation: null,
    });
    expect((await f.call("ana-phone", "POST")).status).toBe(405);
  });

  it("takes identity only from the session, and only a bounded token in an allowed environment", async () => {
    const f = await relay("production");
    f.signIn("ana-phone", "ana");
    const refused = [
      { token: token(1), environment: "production", userId: "ben" },
      { token: token(1), environment: "production", sessionId: "session-ben-phone" },
      { token: token(1), environment: "production", topic: "com.example.other" },
      { token: token(1), environment: "sandbox" },
      { token: token(0xab).toUpperCase(), environment: "production" },
      { token: "ab".repeat(31), environment: "production" },
      { token: "ab".repeat(101), environment: "production" },
      { token: token(1) },
    ];
    for (const body of refused) expect((await f.call("ana-phone", "PUT", body)).status).toBe(400);
    expect((await f.remove("ana-phone", "1")).status).toBe(400);
    expect((await f.remove("ana-phone", 0)).status).toBe(400);
    expect(f.bindings()).toEqual([]);
    expect((await f.put("ana-phone", token(1), "production")).status).toBe(200);
    expect(f.bindings()).toEqual([
      { userId: "ana", sessionId: "session-ana-phone", token: token(1), generation: 1 },
    ]);
  });

  it("removes a binding only at the generation it names, and only the caller's", async () => {
    const f = await relay();
    f.signIn("ana-phone", "ana");
    f.signIn("ben-phone", "ben");
    await f.put("ana-phone", token(1));
    await f.put("ana-phone", token(2));
    // A late removal of the earlier binding keeps the newer one.
    expect(await (await f.remove("ana-phone", 1)).json()).toEqual({
      ok: true,
      available: true,
      enabled: true,
      generation: 2,
    });
    expect(await (await f.remove("ben-phone", 2)).json()).toMatchObject({ enabled: false });
    expect(f.bindings()).toHaveLength(1);
    f.queue(2, "ana");
    expect(await (await f.remove("ana-phone", 2)).json()).toMatchObject({ enabled: false });
    expect(f.bindings()).toEqual([]);
    expect(f.queued()).toEqual([]);
    expect((await f.remove("ana-phone", 2)).status).toBe(200);
  });

  it("ends a revoked sign-in's binding and queue before the revoke answers", async () => {
    const f = await relay();
    f.signIn("ana-phone", "ana");
    f.signIn("ana-tablet", "ana");
    f.signIn("ana-desktop", "ana", "desktop");
    const revoked = await generationOf(await f.put("ana-phone", token(1)));
    const kept = await generationOf(await f.put("ana-tablet", token(2)));
    f.queue(revoked, "ana");
    f.queue(kept, "ana");
    expect((await f.revoke("ana-desktop", "session-ana-phone")).status).toBe(200);
    expect(f.bindings()).toEqual([expect.objectContaining({ sessionId: "session-ana-tablet" })]);
    expect(f.queued()).toEqual([kept]);
    expect((await f.call("ana-phone", "GET")).status).toBe(401);
    // The relay remembers the revoked sign-in until it would have expired, then forgets it.
    expect(f.revokedSessions()).toEqual([
      { session_id: "session-ana-phone", expires_at_ms: 1_000_000 },
    ]);
    f.storage.sweepExpiredPushDevices(999_999);
    expect(f.revokedSessions()).toHaveLength(1);
    f.storage.sweepExpiredPushDevices(1_000_000);
    expect(f.revokedSessions()).toEqual([]);
  });

  it("never lets one account's revoke fence another account's sign-in", async () => {
    const f = await relay();
    f.signIn("ana-desktop", "ana", "desktop");
    f.signIn("ben-phone", "ben");
    expect((await f.revoke("ana-desktop", "session-ben-phone")).status).toBe(404);
    expect(await (await f.put("ben-phone", token(1))).json()).toMatchObject({ enabled: true });
  });

  it("ends an account's bindings and queue when the account is deleted", async () => {
    const f = await relay();
    f.signIn("ana-phone", "ana");
    f.signIn("ben-phone", "ben");
    const ana = await generationOf(await f.put("ana-phone", token(1)));
    const ben = await generationOf(await f.put("ben-phone", token(2)));
    f.queue(ana, "ana");
    f.queue(ben, "ben");
    f.signIn("ana-old", "ana");
    expect((await f.revoke("ana-phone", "session-ana-old")).status).toBe(200);
    expect(f.revokedSessions()).toHaveLength(1);
    initializeAccountDeletion(f.storage, DELETION_KEY);
    fenceAccount(f.storage, DELETION_KEY, "ana", "ana@dohc.test");
    expect(f.bindings()).toEqual([expect.objectContaining({ userId: "ben" })]);
    expect(f.queued()).toEqual([ben]);
    expect(f.revokedSessions()).toEqual([]);
    expect((await f.put("ana-phone", token(3))).status).toBe(404);
    // A bind that passed the route's check before the fence still cannot land.
    expect(() =>
      f.storage.bindPushDevice({
        userId: "ana",
        sessionId: "session-ana-phone",
        sessionExpiresAtMs: 1_000_000,
        token: token(3),
        environment: "sandbox",
        topic: TOPIC,
        nowMs: 2_000,
      }),
    ).toThrow(expect.objectContaining({ code: "not_found" }));
  });
});

it("keeps browser subscriptions and the generation counter through the upgrade", async () => {
  const storage = await testStorage();
  const dbPath = storagePath(storage);
  closeTestStorage(storage);
  // Put the store back as the browser-only schema left it, with one subscription.
  const db = inspectDatabase(dbPath, { foreignKeys: true });
  db.exec(`DROP TABLE sync_relay_push_subscriptions;
    DELETE FROM sync_relay_migrations WHERE migration_id = 'push-native-devices-v1';
    UPDATE sync_relay_push_generations SET last_generation = 7;`);
  db.exec(PUSH_SCHEMA.sync_relay_push_subscriptions);
  db.exec(PUSH_SCHEMA.idx_sync_relay_push_subscriptions_account);
  const installationId = "installation-000000001";
  db.prepare(`INSERT INTO sync_relay_push_subscriptions (installation_id, account_user_id, session_id,
    endpoint, p256dh, auth, vapid_key_id, generation, created_at_ms, updated_at_ms, expires_at_ms)
    VALUES (?, 'ana', 'session-ana', 'https://push.example.test/send/one', ?, ?, ?, 7, 1, 1, 1000000)`).run(
    installationId,
    `B${"a".repeat(86)}`,
    "a".repeat(22),
    "0".repeat(64),
  );
  db.close();

  const reopened = reopenTestStorage(dbPath);
  expect(reopened.readPushSubscription(installationId)).toMatchObject({
    userId: "ana",
    sessionId: "session-ana",
    endpoint: "https://push.example.test/send/one",
    generation: 7,
  });
  expect(
    inspect(dbPath, (inspection) => [
      inspection.prepare("SELECT kind FROM sync_relay_push_subscriptions").all(),
      inspection
        .prepare("SELECT name FROM sqlite_schema WHERE name = 'sync_relay_push_installation_names'")
        .all(),
    ]),
  ).toEqual([[{ kind: "web" }], []]);
  expect(
    reopened.bindPushDevice({
      userId: "ana",
      sessionId: "session-ana-phone",
      sessionExpiresAtMs: 1_000_000,
      token: token(1),
      environment: "sandbox",
      topic: TOPIC,
      nowMs: 2_000,
    }).generation,
  ).toBe(8);
  // The upgraded store opens again under its own marker.
  closeTestStorage(reopened);
  expect(reopenTestStorage(dbPath).readPushSubscription(installationId)).not.toBeNull();
});
