import { createDecipheriv, createECDH, hkdfSync, type ECDH } from "node:crypto";
import { AGENT_CHANNEL_WIRE_ID } from "@dohc/security-contract/chat-wire-ids";
import { UnauthorizedError, type SessionKind } from "@dohc/workspace-auth/session";
import { afterEach, describe, expect, it } from "vitest";
import type { ApnsClient } from "./apnsClient";
import { androidPushConfig, readPushConfig, type PushConfig } from "./pushConfig";
import { createPushSender, type PreparedPushRequest } from "./pushSender";
import { fenceAccount, initializeAccountDeletion } from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import { PUSH_DELIVERY_ATTEMPTS } from "./storage/pushDeliveries";
import { ANDROID_ADDRESS_SETTLES_MS } from "./storage/pushDevices";
import { initializePushDeviceSchema, PUSH_ANDROID_DEVICES } from "./storage/pushSchema";
import {
  chatChannelCreate,
  chatMessageAppend,
  chatThreadCreate,
  closeTestStorage,
  closeTestStorages,
  inspectDatabase,
  reopenTestStorage,
  sequenced,
  storagePath,
  testHandler,
  testStorage,
  type ChatOp,
} from "./testing";

afterEach(closeTestStorages);

const W = "workspace";
const TOPIC = "com.example.phone";
const DELETION_KEY = "account-deletion-key-at-least-32-bytes";
const ecdh = () => {
  const key = createECDH("prime256v1");
  key.generateKeys();
  return key;
};
function serverKey(hosts?: string): PushConfig {
  const vapid = ecdh();
  return readPushConfig({
    DOHC_RELAY_PUSH_VAPID_PUBLIC_KEY: vapid.getPublicKey().toString("base64url"),
    DOHC_RELAY_PUSH_VAPID_PRIVATE_KEY: Buffer.concat([Buffer.alloc(32), vapid.getPrivateKey()])
      .subarray(-32)
      .toString("base64url"),
    DOHC_RELAY_PUSH_VAPID_SUBJECT: "mailto:push@example.test",
    ...(hosts === undefined ? {} : { DOHC_RELAY_PUSH_HOSTS: hosts }),
  })!;
}
const config = serverKey();
const AUTH = Buffer.alloc(16, 7);
const endpoint = (name: string) => `https://fcm.googleapis.com/fcm/send/${name.padEnd(24, "x")}`;

interface Phone {
  key: ECDH;
  device: { endpoint: string; p256dh: string; auth: string; vapidPublicKey: string };
}
function phone(name: string, vapidPublicKey = config.publicKey): Phone {
  const key = ecdh();
  return {
    key,
    device: {
      endpoint: endpoint(name),
      p256dh: key.getPublicKey().toString("base64url"),
      auth: AUTH.toString("base64url"),
      vapidPublicKey,
    },
  };
}

/** Reads one push the way the phone does (RFC 8291). */
function open(phone: Phone, body: Buffer): Record<string, unknown> {
  const salt = body.subarray(0, 16);
  const sender = body.subarray(21, 21 + body[20]!);
  const sealed = body.subarray(21 + body[20]!);
  const ikm = hkdfSync(
    "sha256",
    phone.key.computeSecret(sender),
    AUTH,
    Buffer.concat([Buffer.from("WebPush: info\0"), phone.key.getPublicKey(), sender]),
    32,
  );
  const derive = (info: string, length: number) =>
    Buffer.from(hkdfSync("sha256", Buffer.from(ikm), salt, Buffer.from(info), length));
  const decipher = createDecipheriv(
    "aes-128-gcm",
    derive("Content-Encoding: aes128gcm\0", 16),
    derive("Content-Encoding: nonce\0", 12),
  );
  decipher.setAuthTag(sealed.subarray(-16));
  const clear = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]);
  return JSON.parse(clear.subarray(0, -1).toString()) as Record<string, unknown>;
}

/** The owner's own workspace, shared with nobody, with an agent chat and a channel. */
async function relay(options: { config?: PushConfig; apns?: boolean } = {}) {
  const current = options.config ?? config;
  const android = androidPushConfig(current);
  const storage = (await testStorage({
    pushConfigured: true,
    apnsConfigured: options.apns ?? false,
    ...(android ? { androidVapidKeyId: android.keyId } : {}),
  })) as StorageContext;
  storage.workspaces.claim({ workspaceId: W, ownerUserId: "owner", createdAtMs: 1 });
  const append = (ops: ChatOp[], originId: string) =>
    storage.appendLogBatch({
      workspaceId: W,
      originId,
      ops: sequenced(ops, storage.maxOriginSeq(W, originId) + 1).map(({ payload, ...op }) => ({
        ...op,
        payloadJson: JSON.stringify(payload),
      })),
    });
  append(
    [
      chatChannelCreate(AGENT_CHANNEL_WIRE_ID, { kind: "agent", name: "Claude" }),
      chatThreadCreate("agent-thread", AGENT_CHANNEL_WIRE_ID),
    ],
    "owner",
  );
  const bind = (made: Phone, sessionId = "owner-phone", userId = "owner") =>
    storage.bindAndroidPushDevice({
      userId,
      sessionId,
      sessionExpiresAtMs: Date.now() + 86_400_000,
      endpoint: made.device.endpoint,
      p256dh: made.device.p256dh,
      auth: made.device.auth,
      vapidKeyId: current.keyId,
      nowMs: Date.now(),
    }).generation;
  const bindApple = (sessionId: string, token = "ab".repeat(32)) =>
    storage.bindPushDevice({
      userId: "owner",
      sessionId,
      sessionExpiresAtMs: Date.now() + 86_400_000,
      token,
      environment: "sandbox",
      topic: TOPIC,
      nowMs: Date.now(),
    }).generation;
  const sent: PreparedPushRequest[] = [];
  const toApple: string[] = [];
  let status: number | Error = 201;
  let appleStatus = 200;
  let sessionValid = true;
  let address = "8.8.8.8";
  const apns = {
    config: { topic: TOPIC, environments: new Set(["sandbox"]) },
    open: async () => ({
      send: async (token: string) => (
        toApple.push(token),
        { status: appleStatus, timestampMs: null }
      ),
    }),
    forgetToken: () => undefined,
    close: async () => undefined,
  } as unknown as ApnsClient;
  const sender = (now?: () => number) =>
    createPushSender({
      storage,
      config: current,
      ...(options.apns ? { apns } : {}),
      ...(now ? { now } : {}),
      sessionIsValid: async () => sessionValid,
      lookupAccountName: () => "Kim",
      lookup: async () => [{ address, family: 4 }],
      transport: async (request) => {
        sent.push(request);
        if (status instanceof Error) throw status;
        return status;
      },
    });
  return {
    storage,
    append,
    bind,
    bindApple,
    sent,
    toApple,
    sender,
    answers: (next: number | Error) => (status = next),
    appleAnswers: (next: number) => (appleStatus = next),
    endSession: () => (sessionValid = false),
    resolveTo: (next: string) => (address = next),
    say(messageId: string, body = "Done.") {
      append(
        [
          chatMessageAppend(messageId, "agent-thread", body, {
            authorUserId: "owner",
            authorKind: "agent",
            authorDisplayName: "Claude",
          }),
        ],
        "owner-agent",
      );
    },
    decide(messageId: string, state: "open" | "resolved", atMs: number) {
      append(
        [
          {
            opKind: "chat.decision.set",
            payload: { threadId: "agent-thread", messageId, state, atMs },
          },
        ],
        "owner",
      );
    },
    rows: () => storage.db.prepare("SELECT * FROM sync_relay_push_deliveries ORDER BY rowid").all(),
    bindings: () =>
      storage.db.prepare(`SELECT * FROM ${PUSH_ANDROID_DEVICES} ORDER BY generation`).all(),
  };
}
const states = (f: { rows(): Record<string, unknown>[] }) => f.rows().map((row) => row.state);

describe("an alert to an Android phone", () => {
  it("reaches a private workspace's owner, urgent, for the delivery's 15 minutes, readable only on the phone", async () => {
    const f = await relay();
    const made = phone("one");
    const generation = f.bind(made);
    f.say("message-one", "the gate code is 4417");
    await f.sender().runOnce();
    expect(states(f)).toEqual(["sent"]);
    const [request] = f.sent;
    expect(request!.destination.url.href).toBe(made.device.endpoint);
    expect(request!.headers).toMatchObject({ urgency: "high", "content-encoding": "aes128gcm" });
    expect(Number(request!.headers.TTL)).toBeGreaterThan(890);
    expect(request!.headers).not.toHaveProperty("topic");
    const wire = JSON.stringify(request!.headers) + request!.body.toString("latin1");
    for (const word of ["the gate code", "Claude", "agent-thread", "message-one"])
      expect(wire).not.toContain(word);
    expect(open(made, request!.body)).toEqual({
      title: "Claude (Kim's agent) replied in Claude",
      body: "the gate code is 4417",
      tag: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/u),
      seq: f.rows()[0]!.relay_seq,
      sound: true,
      generation,
      workspaceId: W,
      threadId: "agent-thread",
      messageId: "message-one",
      deliveryId: f.rows()[0]!.delivery_id,
    });
  });

  it("says nothing of the sender or message with previews off, and carries the sound choice", async () => {
    const f = await relay();
    const made = phone("one");
    f.bind(made);
    f.storage.updatePushNotificationPreferences({
      userId: "owner",
      sessionId: "owner-phone",
      patch: { showPreviews: false, sound: false },
      nowMs: Date.now(),
    });
    f.say("m1", "the gate code is 4417");
    await f.sender().runOnce();
    expect(open(made, f.sent[0]!.body)).toMatchObject({
      title: "dohc",
      body: "New agent answer",
      sound: false,
    });
  });

  it("fits a long message in what a push service takes", async () => {
    const f = await relay();
    const made = phone("one");
    f.bind(made);
    f.say("m1", "漢".repeat(5000));
    await f.sender().runOnce();
    expect(f.sent[0]!.body.length).toBeLessThanOrEqual(4096);
    expect(open(made, f.sent[0]!.body).body).toMatch(/^漢+…$/u);
  });

  it("gives an open question a tag of its own, and sends none once it is answered", async () => {
    const f = await relay();
    const made = phone("one");
    f.bind(made);
    const sender = f.sender();
    f.say("m1");
    await sender.runOnce();
    f.say("m2");
    await sender.runOnce();
    f.say("question", "Ship it?");
    f.decide("question", "open", 10);
    await sender.runOnce();
    const [first, second, question] = f.sent.map((request) => open(made, request.body));
    expect(second!.tag).toBe(first!.tag);
    expect(Number(second!.seq)).toBeGreaterThan(Number(first!.seq));
    expect(question!.tag).not.toBe(first!.tag);
    // Only an iPhone's alert takes a reply, so a question's holds nothing any other alert doesn't.
    expect(Object.keys(question!).toSorted()).toEqual(Object.keys(first!).toSorted());
    f.say("answered", "And this?");
    f.decide("answered", "open", 20);
    f.decide("answered", "resolved", 30);
    expect(await sender.runOnce()).toBe(false);
    expect(f.sent).toHaveLength(3);
  });

  it.each([404, 410])("lets go of an address Google answers %i for", async (status) => {
    const f = await relay();
    f.bind(phone("one"));
    f.storage.db
      .prepare(`UPDATE ${PUSH_ANDROID_DEVICES} SET created_at_ms = created_at_ms - ?`)
      .run(ANDROID_ADDRESS_SETTLES_MS);
    f.answers(status);
    f.say("m1");
    await f.sender().runOnce();
    expect(f.bindings()).toEqual([]);
    expect(f.rows()).toEqual([]);
  });

  // Seen on 2026-12-24: 410 for an address made two seconds before, after which nothing reached that phone.
  it("tries again at an address Google made a moment ago and says is gone, and keeps the phone", async () => {
    const f = await relay();
    f.bind(phone("one"));
    f.say("m1");
    let at = Date.now();
    const sender = f.sender(() => at);
    f.answers(410);
    for (let tries = 1; tries <= PUSH_DELIVERY_ATTEMPTS; tries++) {
      await sender.runOnce();
      expect(states(f)).toEqual([tries < PUSH_DELIVERY_ATTEMPTS ? "pending" : "dropped"]);
      at += 60_000;
    }
    expect(f.bindings()).toHaveLength(1);
    f.answers(201);
    f.say("m2");
    await sender.runOnce();
    expect(states(f)).toEqual(["dropped", "sent"]);
  });

  it.each([
    [429, "pending"],
    [503, "pending"],
    [403, "dropped"],
    [302, "dropped"],
    [new Error("reset"), "pending"],
  ] as const)("on %s leaves the alert %s and the phone registered", async (answer, state) => {
    const f = await relay();
    f.bind(phone("one"));
    f.answers(answer);
    f.say("m1");
    await f.sender().runOnce();
    expect(states(f)).toEqual([state]);
    expect(f.bindings()).toHaveLength(1);
  });

  it("contacts no address off Google's push service, nor Google's name on a private address", async () => {
    const f = await relay();
    f.bind(phone("one"));
    f.storage.db
      .prepare(`UPDATE ${PUSH_ANDROID_DEVICES} SET endpoint = 'https://push.example.test/x'`)
      .run();
    f.say("m1");
    await f.sender().runOnce();
    const g = await relay();
    g.bind(phone("one"));
    g.resolveTo("10.0.0.4");
    g.say("m1");
    await g.sender().runOnce();
    for (const each of [f, g]) {
      expect(each.sent).toEqual([]);
      expect(states(each)).toEqual(["dropped"]);
    }
  });

  it("sends nothing once the sign-in, the workspace's place on the phone, or the category ends", async () => {
    const ended = await relay();
    ended.bind(phone("one"));
    ended.say("m1");
    ended.endSession();
    await ended.sender().runOnce();
    const hidden = await relay();
    hidden.bind(phone("one"));
    hidden.say("m1");
    hidden.storage.setShowOnPhone({ userId: "owner", workspaceId: W, showOnPhone: false });
    await hidden.sender().runOnce();
    const muted = await relay();
    muted.bind(phone("one"));
    muted.storage.updatePushNotificationPreferences({
      userId: "owner",
      sessionId: "owner-phone",
      patch: { categories: { agent: false } },
      nowMs: Date.now(),
    });
    muted.say("m1");
    await muted.sender().runOnce();
    for (const each of [ended, hidden, muted]) expect(each.sent).toEqual([]);
  });
});

describe("an Android phone beside an iPhone", () => {
  it("alerts both, each through its own service", async () => {
    const f = await relay({ apns: true });
    f.bindApple("owner-iphone");
    f.bind(phone("one"));
    f.say("m1");
    const sender = f.sender();
    while (await sender.runOnce());
    expect(f.toApple).toEqual(["ab".repeat(32)]);
    expect(f.sent).toHaveLength(1);
    expect(states(f)).toEqual(["sent", "sent"]);
  });

  it("still alerts Android while Apple refuses the server's key", async () => {
    const f = await relay({ apns: true });
    f.bindApple("owner-iphone");
    const sender = f.sender();
    f.appleAnswers(403);
    f.say("m1");
    await sender.runOnce();
    f.bind(phone("one"));
    f.say("m2");
    while (await sender.runOnce());
    expect(f.toApple).toHaveLength(1);
    expect(f.sent).toHaveLength(1);
  });

  it("wakes for an Android alert on a server without Apple's key", async () => {
    const f = await relay();
    f.bind(phone("one"));
    const sender = f.sender();
    sender.start();
    f.say("m1");
    await expect.poll(() => f.sent.length).toBe(1);
    await sender.close();
  });

  it("holds one binding for a sign-in, whichever kind came last", async () => {
    const f = await relay({ apns: true });
    f.bindApple("owner-phone");
    f.say("m1");
    f.bind(phone("one"));
    expect(f.rows()).toEqual([]);
    expect(f.storage.readPushDevice({ userId: "owner", sessionId: "owner-phone", nowMs: 1 })).toBe(
      null,
    );
    f.bindApple("owner-phone");
    expect(f.bindings()).toEqual([]);
  });

  it("counts both kinds towards the account's limit", async () => {
    const f = await relay({ apns: true });
    for (let n = 0; n < 10; n++) {
      f.bindApple(`apple-${n}`, n.toString(16).padStart(2, "0").repeat(32));
      f.bind(phone(`android-${n}`), `android-${n}`);
    }
    expect(() => f.bind(phone("more"), "more")).toThrow(/too many devices/u);
    expect(() => f.bindApple("more", "ff".repeat(32))).toThrow(/too many devices/u);
  });
});

describe("an Android sign-in's registration", () => {
  async function routes(options: Parameters<typeof relay>[0] = {}) {
    const f = await relay(options);
    const sessions = new Map<string, [string, SessionKind]>([
      ["owner-phone", ["owner", "phone"]],
      ["ben-phone", ["ben", "phone"]],
      ["owner-desktop", ["owner", "desktop"]],
    ]);
    const android = androidPushConfig(options.config ?? config);
    const handler = testHandler(f.storage, {
      ...(android ? { androidPush: android } : {}),
      resolvePhoneCapableAccountSession: async (request) => {
        const id = request.headers.get("authorization")?.replace("Bearer ", "") ?? "";
        const found = sessions.get(id);
        if (!found) throw new UnauthorizedError();
        return {
          userId: found[0],
          sessionId: id,
          expiresAtMs: Date.now() + 86_400_000,
          clientKind: found[1],
        };
      },
    });
    const call = async (
      credential: string,
      method: string,
      body?: unknown,
      path = "android-devices",
    ) => {
      const response = await handler(
        new Request(`http://relay.test/sync/push/${path}`, {
          method,
          headers: {
            authorization: `Bearer ${credential}`,
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
      return [response.status, await response.json()] as const;
    };
    return { ...f, call };
  }
  const off = { ok: true, available: true, enabled: false, generation: null };

  it("gives only a phone the server's key, binds it, and removes it at its generation", async () => {
    const f = await routes();
    const vapidPublicKey = config.publicKey;
    expect((await f.call("owner-desktop", "GET"))[0]).toBe(404);
    expect(await f.call("owner-phone", "GET")).toEqual([200, { ...off, vapidPublicKey }]);
    const { device } = phone("one");
    const [status, bound] = await f.call("owner-phone", "PUT", device);
    expect([status, bound]).toEqual([
      200,
      { ok: true, available: true, enabled: true, generation: 1, vapidPublicKey },
    ]);
    // The same address again is the same binding, and no answer holds the address.
    expect(await f.call("owner-phone", "PUT", device)).toEqual([200, bound]);
    expect(JSON.stringify(bound)).not.toContain("fcm");
    expect((await f.call("owner-phone", "PUT", phone("two").device))[1]).toMatchObject({
      generation: 2,
    });
    expect((await f.call("owner-phone", "DELETE", { generation: 1 }))[1]).toMatchObject({
      enabled: true,
    });
    expect((await f.call("ben-phone", "DELETE", { generation: 2 }))[0]).toBe(200);
    expect(f.bindings()).toHaveLength(1);
    expect(await f.call("owner-phone", "DELETE", { generation: 2 })).toEqual([
      200,
      { ...off, vapidPublicKey },
    ]);
  });

  it("refuses any address but Google's push service, and keys no alert could use", async () => {
    const f = await routes();
    const { device } = phone("one");
    const refused = [
      "http://fcm.googleapis.com/fcm/send/aaaaaaaaaaaaaaaaaaaaaaaa",
      "https://push.example.test/fcm/send/aaaaaaaaaaaaaaaaaaaaaaaa",
      "https://fcm.googleapis.com.example.test/fcm/send/aaaaaaaaaaaaaaaaaaaaaaaa",
      "https://fcm.googleapis.com@example.test/fcm/send/aaaaaaaaaaaaaaaaaaaaaaaa",
      "https://fcm.googleapis.com:8443/fcm/send/aaaaaaaaaaaaaaaaaaaaaaaa",
      "https://fcm.googleapis.com/fcm/send/../../v1/projects/aaaaaaaaaaaaaaaa",
      "https://fcm.googleapis.com/fcm/send/aaaaaaaaaaaaaaaaaaaaaaaa?x=1",
      "https://fcm.googleapis.com/fcm/send/aaaaaaaaaaaaaaaaaaaaaaaa#x",
      `${device.endpoint}\n`,
    ].map((value) => ({ ...device, endpoint: value }));
    for (const body of [
      ...refused,
      { ...device, p256dh: `B${"a".repeat(86)}` },
      { ...device, auth: "a".repeat(22) },
      { ...device, auth: "AAAA" },
      { ...device, userId: "ben" },
      { endpoint: device.endpoint },
    ])
      expect((await f.call("owner-phone", "PUT", body))[0], JSON.stringify(body)).toBe(400);
    expect(f.bindings()).toEqual([]);
  });

  it("refuses an address made with another server key, and forgets those of a key since changed", async () => {
    const f = await routes();
    const other = serverKey();
    expect((await f.call("owner-phone", "PUT", phone("one", other.publicKey).device))[0]).toBe(409);
    f.bind(phone("one"));
    f.say("m1");
    createPushSender({
      storage: f.storage,
      config: other,
      sessionIsValid: async () => true,
      lookupAccountName: () => null,
    }).start();
    expect(f.bindings()).toEqual([]);
    expect(f.rows()).toEqual([]);
  });

  it("forgets an old key's addresses also where the operator leaves Google out", async () => {
    const f = await relay();
    f.bind(phone("one"));
    createPushSender({
      storage: f.storage,
      config: serverKey("push.example.test"),
      sessionIsValid: async () => true,
      lookupAccountName: () => null,
    }).start();
    expect(f.bindings()).toEqual([]);
  });

  it("moves an address to the sign-in that brings it", async () => {
    const f = await routes();
    const { device } = phone("one");
    await f.call("owner-phone", "PUT", device);
    f.say("m1");
    await f.call("ben-phone", "PUT", device);
    expect(f.bindings()).toEqual([expect.objectContaining({ account_user_id: "ben" })]);
    expect(f.rows()).toEqual([]);
  });

  it("is off where the server has no key, or its operator leaves Google out", async () => {
    const f = await routes({ config: serverKey("push.example.test") });
    expect(await f.call("owner-phone", "GET")).toEqual([200, { ok: true, available: false }]);
    expect((await f.call("owner-phone", "PUT", phone("one").device))[0]).toBe(409);
    expect((await f.call("owner-phone", "GET", undefined, "devices/preferences"))[1]).toEqual({
      ok: true,
      available: false,
    });
    const on = await routes();
    expect(
      (await on.call("owner-phone", "GET", undefined, "devices/preferences"))[1],
    ).toMatchObject({ available: true });
    expect((await on.call("owner-phone", "GET", undefined, "devices"))[1]).toEqual({
      ok: true,
      available: false,
    });
  });

  it("ends with the sign-in, whose late registration can't bind, and with the account", async () => {
    const f = await relay();
    f.bind(phone("one"));
    f.say("m1");
    const fence = { userId: "owner", sessionId: "owner-phone", attemptId: "a" };
    f.storage.fencePushSession({ ...fence, expiresAtMs: Date.now() + 1_000_000 });
    expect(() => f.bind(phone("two"))).toThrow(expect.objectContaining({ code: "not_found" }));
    f.storage.settlePushSessionFence({ ...fence, revokedExpiresAtMs: Date.now() + 1_000_000 });
    expect([f.bindings(), f.rows()]).toEqual([[], []]);
    expect(() => f.bind(phone("two"))).toThrow(expect.objectContaining({ code: "not_found" }));

    f.bind(phone("three"), "owner-tablet");
    f.storage.sweepExpiredPushDevices(Date.now());
    expect(f.bindings()).toHaveLength(1);
    initializeAccountDeletion(f.storage, DELETION_KEY);
    fenceAccount(f.storage, DELETION_KEY, "owner", "owner@dohc.test");
    expect(f.bindings()).toEqual([]);
    expect(() => f.bind(phone("four"), "owner-tablet")).toThrow(
      expect.objectContaining({ code: "not_found" }),
    );
  });

  it("goes when the sign-in expires", async () => {
    const f = await relay();
    f.bind(phone("one"));
    f.storage.sweepExpiredPushDevices(Date.now() + 86_400_000);
    expect(f.bindings()).toEqual([]);
  });
});

it("adds its table beside the ones an earlier relay checks, and refuses one it didn't make", async () => {
  const storage = await testStorage();
  const path = storagePath(storage);
  closeTestStorage(storage);
  // As the relay before this one left it.
  const before = inspectDatabase(path, { foreignKeys: true });
  before.exec(`DROP TABLE ${PUSH_ANDROID_DEVICES};
    DELETE FROM sync_relay_migrations WHERE migration_id = 'push-android-devices-v1';`);
  before.close();
  const upgraded = reopenTestStorage(path) as StorageContext;
  expect(upgraded.db.prepare(`SELECT count(*) AS n FROM ${PUSH_ANDROID_DEVICES}`).get()).toEqual({
    n: 0,
  });
  expect(() => initializePushDeviceSchema(upgraded.db)).not.toThrow();
  closeTestStorage(upgraded);
  const damaged = inspectDatabase(path, { foreignKeys: true });
  damaged.exec("DELETE FROM sync_relay_migrations WHERE migration_id = 'push-android-devices-v1'");
  damaged.close();
  expect(() => reopenTestStorage(path)).toThrow(/unmarked push subscription schema/u);
});

it("reads values nobody set as alerts off, and an empty host list as the usual one", () => {
  const empty = {
    DOHC_RELAY_PUSH_VAPID_PUBLIC_KEY: "",
    DOHC_RELAY_PUSH_VAPID_PRIVATE_KEY: "",
    DOHC_RELAY_PUSH_VAPID_SUBJECT: "",
    DOHC_RELAY_PUSH_HOSTS: "",
  };
  expect(readPushConfig(empty)).toBeUndefined();
  expect(() => readPushConfig({ ...empty, DOHC_RELAY_PUSH_VAPID_SUBJECT: "mailto:a@b.c" })).toThrow(
    /Missing push configuration/u,
  );
  expect(androidPushConfig(serverKey(""))).toBeDefined();
});
