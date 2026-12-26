import { createECDH } from "node:crypto";
import { AGENT_CHANNEL_WIRE_ID } from "@dohc/security-contract/chat-wire-ids";
import { afterEach, expect, it } from "vitest";
import { readPushConfig } from "./pushConfig";
import type { StorageContext } from "./storage/context";
import type { PostNoticeInput } from "./storage/notices";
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

afterEach(closeTestStorages);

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
  const generation = storage.bindPushDevice({
    userId: "owner",
    sessionId: "owner-phone",
    sessionExpiresAtMs: Date.now() + 1_000_000,
    token: "ab".repeat(32),
    environment: "sandbox",
    topic: "com.example.phone",
    accountName: "Kim",
    nowMs: Date.now(),
  }).generation;
  let browsers = 0;
  const browser = (userId: string, accountName: string, browserExpiresAtMs: number | null = null) =>
    storage.bindPushSubscription({
      installationId: `installation-00000000${++browsers}`,
      userId,
      sessionId: `${userId}-browser-${browsers}`,
      sessionExpiresAtMs: Date.now() + 1_000_000,
      endpoint: `https://push.example.test/send/${browsers}`,
      p256dh: `B${"a".repeat(86)}`,
      auth: "a".repeat(22),
      vapidKeyId: config.keyId,
      browserExpiresAtMs,
      nowMs: Date.now(),
      accountName,
    });
  return {
    storage,
    generation,
    append,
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

it("sweeps an expired browser and its queued deliveries without dropping live bindings", async () => {
  const f = await fixture({ browsers: true });
  const early = f.browser("owner", "Kim", Date.now() + 60_000);
  const later = f.browser("owner", "Kim");
  f.say("alice", "message", "team-thread", "@Kim I do");
  const generations = () => f.rows().map((row) => row.generation);
  f.storage.sweepExpiredPushDevices(early.expiresAtMs - 1);
  expect(generations()).toContain(early.generation);
  f.storage.sweepExpiredPushDevices(early.expiresAtMs);
  expect(f.storage.readPushSubscription(early.installationId)).toBeNull();
  expect(generations()).not.toContain(early.generation);
  expect(generations()).toContain(later.generation);
  expect(f.phoneRows()).toHaveLength(1);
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
