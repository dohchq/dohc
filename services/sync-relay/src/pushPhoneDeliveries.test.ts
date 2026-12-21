import { createECDH } from "node:crypto";
import { AGENT_CHANNEL_WIRE_ID } from "@dohc/security-contract/chat-wire-ids";
import { accountDeletionIdentity } from "@dohc/workspace-auth/accountDeletion";
import { afterEach, expect, it, vi } from "vitest";
import { phoneCanShow } from "./chatMessageInterest";
import { readPushConfig } from "./pushConfig";
import { createPushSender, type PushTransport } from "./pushSender";
import { fenceAccount, initializeAccountDeletion } from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import type { PostNoticeInput } from "./storage/notices";
import {
  claimPushDelivery,
  finishPushDelivery,
  nextPushDeliveryAt,
  PUSH_SENDER_ATTEMPTS_PER_MINUTE,
  PUSH_DELIVERY_EXPIRY_MS,
  recordNoticePushDeliveries,
} from "./storage/pushDeliveries";
import {
  chatChannelCreate,
  chatMessageAppend,
  chatThreadCreate,
  closeTestStorages,
  sequenced,
  testStorage,
  type ChatOp,
} from "./testing";

const W = "workspace";
const DELETION_KEY = "account-deletion-key-at-least-32-bytes";
const vapid = createECDH("prime256v1");
vapid.generateKeys();
const config = readPushConfig({
  DOHC_RELAY_PUSH_VAPID_PUBLIC_KEY: vapid.getPublicKey().toString("base64url"),
  DOHC_RELAY_PUSH_VAPID_PRIVATE_KEY: Buffer.concat([Buffer.alloc(32), vapid.getPrivateKey()])
    .subarray(-32)
    .toString("base64url"),
  DOHC_RELAY_PUSH_VAPID_SUBJECT: "mailto:push@example.test",
  DOHC_RELAY_PUSH_HOSTS: "push.example.test",
})!;

afterEach(async () => {
  vi.restoreAllMocks();
  await closeTestStorages();
});

/**
 * The owner's workspace with a channel, a DM, and an agent chat, a share of
 * the channel to Alice, and the owner's phone, named Kim. `browsers` turns
 * browser push on too.
 */
async function fixture(options: { browsers?: boolean } = {}) {
  const storage = (await testStorage({
    apnsConfigured: true,
    pushConfigured: options.browsers ?? false,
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
      chatChannelCreate("team", {
        kind: "channel",
        name: "Team",
        type: "both",
        folderPath: "team",
      }),
      chatChannelCreate("direct", { kind: "dm", name: "Alice" }),
      // Only the reserved agent wire id makes a chat an agent's.
      chatChannelCreate(AGENT_CHANNEL_WIRE_ID, { kind: "agent", name: "Claude" }),
      chatThreadCreate("team-thread", "team"),
      chatThreadCreate("dm-thread", "direct"),
      chatThreadCreate("agent-thread", AGENT_CHANNEL_WIRE_ID),
    ],
    "owner",
  );
  storage.createShare({
    share: {
      shareId: "share",
      workspaceId: W,
      granterUserId: "owner",
      createdAtMs: 1,
      selectorJson: JSON.stringify({ kind: "chat", channelWireId: "team" }),
      labels: { subjectName: "Team" },
    },
    grant: {
      grantId: "grant",
      shareId: "share",
      principalKind: "user",
      principalUserId: "alice",
      principalEmail: null,
      access: "read-write",
      generation: 1,
      status: "active",
      createdAtMs: 1,
      revokedAtMs: null,
      parentGrantId: null,
    },
  });
  const phone = (userId: string, accountName: string) =>
    storage.bindPushDevice({
      userId,
      sessionId: `${userId}-phone`,
      sessionExpiresAtMs: Date.now() + 1_000_000,
      token: (userId === "owner" ? "ab" : "cd").repeat(32),
      environment: "sandbox",
      topic: "com.example.phone",
      accountName,
      nowMs: Date.now(),
    }).generation;
  let browsers = 0;
  const browser = (userId: string, accountName: string) =>
    storage.bindPushSubscription({
      installationId: `installation-00000000${++browsers}`,
      userId,
      sessionId: `${userId}-browser-${browsers}`,
      sessionExpiresAtMs: Date.now() + 1_000_000,
      endpoint: `https://push.example.test/send/${browsers}`,
      p256dh: `B${"a".repeat(86)}`,
      auth: "a".repeat(22),
      vapidKeyId: config.keyId,
      browserExpiresAtMs: null,
      nowMs: Date.now(),
      accountName,
    });
  const generation = phone("owner", "Kim");
  return {
    storage,
    generation,
    append,
    phone,
    browser,
    say(author: string, messageId: string, threadId: string, body: string, extra = {}) {
      append(
        [chatMessageAppend(messageId, threadId, body, { authorUserId: author, ...extra })],
        author,
      );
    },
    agent(messageId: string, threadId: string, body = "Done.") {
      append(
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
    notice(messageId: string, threadId: string, nowMs = Date.now(), noticeId = "agent-run:1") {
      const input: PostNoticeInput = {
        noticeId,
        recipientUserId: "owner",
        reach: { workspaceId: W },
        kind: "agent-run",
        title: "Your agent finished",
        body: "",
        target: { thread: threadId, message: messageId },
        originInstallId: "install-a",
        senderUserId: "owner",
        senderLabel: "Claude",
        nowMs,
      };
      storage.postNotice(input);
    },
    rows: () => storage.db.prepare("SELECT * FROM sync_relay_push_deliveries ORDER BY rowid").all(),
    phoneRows: () =>
      storage.db
        .prepare(
          "SELECT * FROM sync_relay_push_deliveries WHERE installation_id IS NULL ORDER BY rowid",
        )
        .all(),
    arrivedAt: (messageId: string) =>
      Number(
        storage.db
          .prepare("SELECT arrived_at_ms FROM sync_relay_push_arrivals WHERE message_id = ?")
          .get(messageId)?.arrived_at_ms,
      ),
  };
}

it.each([
  ["dm", "dm-thread"],
  ["agent", "agent-thread"],
] as const)("alerts the owner's phone for a %s", async (reason, threadId) => {
  const f = await fixture();
  if (reason === "agent") f.agent("message", threadId);
  else f.say("alice", "message", threadId, "I do");
  expect(f.rows()).toEqual([
    expect.objectContaining({
      account_user_id: "owner",
      installation_id: null,
      generation: f.generation,
      message_id: "message",
      reason,
      state: "pending",
      sender_key: reason === "agent" ? "user:owner" : "user:alice",
    }),
  ]);
});

it("alerts a share grantee's browser but never their phone", async () => {
  const f = await fixture({ browsers: true });
  f.phone("alice", "Alice");
  f.browser("alice", "Alice");
  f.say("owner", "message", "team-thread", "@Alice can you book it?");
  expect(f.rows()).toEqual([
    expect.objectContaining({
      account_user_id: "alice",
      installation_id: "installation-000000001",
    }),
  ]);
});

it("queues nothing for the phone of a workspace with Show on phone off", async () => {
  const f = await fixture({ browsers: true });
  f.browser("owner", "Kim");
  f.storage.setShowOnPhone({ userId: "owner", workspaceId: W, showOnPhone: false });
  f.say("alice", "message", "team-thread", "@Kim I do");
  f.agent("answer", "team-thread");
  f.notice("answer", "team-thread");
  expect(f.phoneRows()).toEqual([]);
  // The browser still alerts as it always has.
  expect(f.rows()).toEqual([expect.objectContaining({ message_id: "message", reason: "mention" })]);
});

it.each(["account"] as const)(
  "queues nothing for a phone once the %s is being deleted",
  async (deleted) => {
    const f = await fixture();
    f.agent("answer", "team-thread");
    expect(phoneCanShow(f.storage, "owner", W, "team-thread")).toBe(true);
    initializeAccountDeletion(f.storage, DELETION_KEY);
    if (deleted === "account") fenceAccount(f.storage, DELETION_KEY, "owner", "owner@dohc.test");
    else
      f.storage.db
        .prepare("INSERT INTO sync_relay_deleted_workspaces VALUES (?)")
        .run(accountDeletionIdentity(DELETION_KEY, `workspace:${W}`));
    expect(phoneCanShow(f.storage, "owner", W, "team-thread")).toBe(false);
    f.storage.tx(() =>
      recordNoticePushDeliveries(f.storage, {
        userId: "owner",
        workspaceId: W,
        threadId: "team-thread",
        messageId: "answer",
        noticeId: "agent-run:1",
        nowMs: Date.now(),
      }),
    );
    expect(f.rows()).toEqual([]);
  },
);

it(`caps one sender at ${PUSH_SENDER_ATTEMPTS_PER_MINUTE} phone alerts a minute to one recipient`, async () => {
  const f = await fixture();
  const threads = Array.from({ length: PUSH_SENDER_ATTEMPTS_PER_MINUTE + 1 }, (_, n) => `t${n}`);
  f.append(
    threads.map((id) => chatThreadCreate(id, "team")),
    "owner",
  );
  for (const id of threads) f.say("alice", `m-${id}`, id, "@Kim ping");
  f.append([chatThreadCreate("bob-thread", "team")], "owner");
  f.say("bob", "from-bob", "bob-thread", "@Kim hello");
  const message = (delivery: { deliveryId: string } | null) =>
    delivery && f.rows().find((row) => row.delivery_id === delivery.deliveryId)?.message_id;
  const now = Date.now();
  const nextMinute = (Math.floor(now / 60_000) + 1) * 60_000;
  const claimed: unknown[] = [];
  for (let n = 0; n <= PUSH_SENDER_ATTEMPTS_PER_MINUTE; n++) {
    const delivery = claimPushDelivery(f.storage, now)!;
    claimed.push(message(delivery));
    finishPushDelivery(f.storage, delivery, "sent", now);
  }
  // Alice's seventh waits; Bob's later message still reaches the same phone.
  expect(claimed).toEqual([...threads.slice(0, -1).map((id) => `m-${id}`), "from-bob"]);
  expect(claimPushDelivery(f.storage, now)).toBeNull();
  expect(nextPushDeliveryAt(f.storage, now)).toBe(nextMinute);
  expect(message(claimPushDelivery(f.storage, nextMinute))).toBe(`m-${threads.at(-1)}`);
});

it("keeps browser alerts as they were: no own-agent reason, no sender cap, no phone rows sent", async () => {
  const f = await fixture({ browsers: true });
  f.browser("owner", "Kim");
  f.agent("answer", "agent-thread");
  expect(f.rows().map((row) => [row.installation_id, row.reason])).toEqual([[null, "agent"]]);
  const threads = Array.from({ length: PUSH_SENDER_ATTEMPTS_PER_MINUTE + 1 }, (_, n) => `t${n}`);
  f.append(
    threads.map((id) => chatThreadCreate(id, "team")),
    "owner",
  );
  for (const id of threads) f.say("alice", `m-${id}`, id, "@Kim ping");
  const now = Date.now();
  for (let n = 0; n < threads.length; n++) {
    const delivery = claimPushDelivery(f.storage, now, { native: false });
    expect(delivery?.installationId).toBe("installation-000000001");
    finishPushDelivery(f.storage, delivery!, "sent", now);
  }
  expect(claimPushDelivery(f.storage, now, { native: false })).toBeNull();

  // The browser sender leaves phone alerts queued, and wakes for them only to expire them.
  const transport = vi.fn<PushTransport>(async () => 201);
  const sender = createPushSender({
    storage: f.storage,
    config,
    transport,
    lookup: async () => [{ address: "8.8.8.8", family: 4 }],
    lookupAccountName: () => "Kim",
    sessionIsValid: async () => true,
    resolveAlertLink: () => "/l/opaque-reference",
  });
  expect(await sender.runOnce()).toBe(false);
  await sender.close();
  expect(transport).not.toHaveBeenCalled();
  const phoneRows = f.phoneRows().filter((row) => row.state === "pending");
  expect(phoneRows.length).toBeGreaterThan(0);
  expect(nextPushDeliveryAt(f.storage, now, Number.MAX_SAFE_INTEGER)).toBe(
    Math.min(...phoneRows.map((row) => Number(row.expires_at_ms))),
  );
});

it("wakes for pending work or terminal retention, and removes retained deliveries at the boundary", async () => {
  const f = await fixture();
  const now = Date.now();
  expect(nextPushDeliveryAt(f.storage, now)).toBeNull();
  f.say("alice", "message", "dm-thread", "First");
  const ready = Number(f.rows()[0]!.available_at_ms);
  expect(nextPushDeliveryAt(f.storage, now)).toBe(Math.max(now, ready));
  const delivery = claimPushDelivery(f.storage, Math.max(now, ready))!;
  finishPushDelivery(f.storage, delivery, "sent", ready);
  const cleanup = delivery.expiresAtMs + PUSH_DELIVERY_EXPIRY_MS;
  expect(nextPushDeliveryAt(f.storage, ready)).toBe(cleanup);
  f.say("alice", "other", "dm-thread", "Second");
  f.storage.db
    .prepare(
      "UPDATE sync_relay_push_deliveries SET expires_at_ms=?,available_at_ms=? WHERE state='pending'",
    )
    .run(cleanup + 100, cleanup + 50);
  expect(nextPushDeliveryAt(f.storage, ready)).toBe(cleanup);
  expect(claimPushDelivery(f.storage, cleanup - 1)).toBeNull();
  expect(f.rows()).toHaveLength(2);
  expect(claimPushDelivery(f.storage, cleanup)).toBeNull();
  expect(f.rows()).toHaveLength(1);
  expect(nextPushDeliveryAt(f.storage, cleanup)).toBe(cleanup + 50);
});
