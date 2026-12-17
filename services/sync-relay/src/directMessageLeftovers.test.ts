import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import {
  fenceAccount,
  initializeAccountDeletion,
  purgeAccountRows,
} from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import {
  claimPushDelivery,
  finishPushDelivery,
  nextPushDeliveryAt,
  PUSH_DELIVERY_EXPIRY_MS,
  readPushLease,
} from "./storage/pushDeliveries";
import {
  closeTestStorage,
  closeTestStorages,
  reopenTestStorage,
  storagePath,
  testStorage,
} from "./testing";
import {
  DIRECT_MESSAGE_MARKERS,
  DIRECT_MESSAGE_TABLES,
  DIRECT_MESSAGES_V1,
  DIRECT_MESSAGES_V2,
  DIRECT_PUSH_DELIVERIES_V1,
} from "./testing/fixtures/directMessageTables";

// Direct messages were removed. A relay that ran them keeps every table, row and attachment byte;
// a fresh relay never creates them. These tests build an old relay from the frozen tables.

afterEach(closeTestStorages);

const NOW = 1_000_000;
const KEY = "account-deletion-key-at-least-32-bytes";
const bytes = (text: string) => new TextEncoder().encode(text);
const sha = (content: Uint8Array) => createHash("sha256").update(content).digest("hex");
const SENT = bytes("ana's photo, sent to ben");
const SENT_GONE = bytes("cara's photo, sent to ana");

// ana talks with ben (c1) and with cara (c2), whose account was deleted before. ben talks with dan (c3).
function seed(db: DatabaseSync): void {
  db.exec(
    `INSERT INTO sync_relay_workspaces (workspace_id, owner_user_id, created_at_ms) VALUES ('trip', 'ana', 0)`,
  );
  const device =
    db.prepare(`INSERT INTO sync_relay_push_subscriptions (kind, account_user_id, session_id,
    apns_token, apns_environment, apns_topic, generation, created_at_ms, updated_at_ms, expires_at_ms)
    VALUES ('apns', ?, ?, ?, 'sandbox', 'test.dohc', ?, 0, 0, ?)`);
  device.run("ana", "phone-ana", "a".repeat(64), 1, NOW * 10);
  device.run("ben", "phone-ben", "b".repeat(64), 2, NOW * 10);
  const conversation = db.prepare(
    "INSERT INTO sync_relay_direct_conversations VALUES (?, ?, 0, ?)",
  );
  conversation.run("c1", '["ana","ben"]', 2);
  conversation.run("c2", '["ana","cara"]', 2);
  conversation.run("c3", '["ben","dan"]', 1);
  const person = db.prepare("INSERT INTO sync_relay_direct_people VALUES (?, ?, 0)");
  for (const [c, user] of [
    ["c1", "ana"],
    ["c1", "ben"],
    ["c2", "ana"],
    ["c3", "ben"],
    ["c3", "dan"],
  ])
    person.run(c!, user!);
  const message = db.prepare("INSERT INTO sync_relay_direct_messages VALUES (?, ?, ?, ?, ?, 0)");
  message.run("c1", 1, "m1", "ana", "hi ben");
  message.run("c1", 2, "m2", "ben", "hi ana");
  message.run("c2", 1, "m3", "cara", "hello");
  message.run("c2", 2, "m4", "ana", "bye");
  message.run("c3", 1, "m5", "dan", "hey ben");
  const attachment = db.prepare(`INSERT INTO sync_relay_direct_attachments
    VALUES (?, ?, ?, ?, 0, 'a.png', 'image/png', ?, ?, 0, ?, 0, ?)`);
  attachment.run("a-sent", "ana", "c1", 1, SENT.length, sha(SENT), SENT, null);
  attachment.run("a-gone", "cara", "c2", 1, SENT_GONE.length, sha(SENT_GONE), SENT_GONE, null);
  attachment.run("a-staged-ana", "ana", null, null, 3, sha(bytes("ana")), bytes("ana"), NOW);
  attachment.run("a-staged-ben", "ben", null, null, 3, sha(bytes("ben")), bytes("ben"), NOW);
  db.exec(`
    INSERT INTO sync_relay_direct_message_attachment_receipts VALUES ('c1', 1, '["a-sent"]'), ('c2', 1, '["a-gone"]');
    INSERT INTO sync_relay_direct_blocks VALUES ('ana', 'ben', 0), ('ben', 'ana', 0), ('ben', 'dan', 0);
    INSERT INTO sync_relay_direct_revisions VALUES ('ana', 3), ('ben', 2);
    INSERT INTO sync_relay_direct_usage VALUES ('ana', 100), ('ben', 50);
    INSERT INTO sync_relay_direct_attachment_usage VALUES ('ana', ${SENT.length}), ('ben', 0);
    INSERT INTO sync_relay_direct_upload_events (user_id, created_at_ms) VALUES ('ana', 0), ('ben', 0);`);
  const push =
    db.prepare(`INSERT INTO sync_relay_direct_push_deliveries (delivery_id, conversation_id, seq,
    message_id, account_user_id, generation, state, attempts, created_at_ms, expires_at_ms, available_at_ms, sender_key)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, 0, ?, 0, ?)`);
  const expires = NOW + PUSH_DELIVERY_EXPIRY_MS;
  push.run("d-to-ana", "c1", 2, "m2", "ana", 1, expires, "user:ben");
  push.run("d-from-ana", "c1", 1, "m1", "ben", 2, expires, "user:ana");
  push.run("d-from-dan", "c3", 1, "m5", "ben", 2, expires, "user:dan");
}

/** A relay that ran Direct messages: their tables, markers and rows, opened by today's code. */
async function oldRelay() {
  const fresh = await testStorage();
  const path = storagePath(fresh);
  closeTestStorage(fresh);
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true });
  for (const sql of [...DIRECT_MESSAGES_V1, ...DIRECT_MESSAGES_V2, ...DIRECT_PUSH_DELIVERIES_V1])
    db.exec(sql);
  for (const marker of DIRECT_MESSAGE_MARKERS)
    db.prepare("INSERT INTO sync_relay_migrations VALUES (?, 0)").run(marker);
  seed(db);
  db.close();
  return { path, storage: reopenTestStorage(path) as unknown as StorageContext };
}

const IDENTITY: Record<(typeof DIRECT_MESSAGE_TABLES)[number], string> = {
  sync_relay_direct_conversations: "conversation_id",
  sync_relay_direct_people: "conversation_id || ':' || user_id",
  sync_relay_direct_messages: "message_id",
  sync_relay_direct_blocks: "blocker_user_id || '>' || blocked_user_id",
  sync_relay_direct_revisions: "user_id",
  sync_relay_direct_usage: "user_id",
  sync_relay_direct_attachments: "attachment_id",
  sync_relay_direct_attachment_usage: "user_id",
  sync_relay_direct_message_attachment_receipts: "conversation_id || ':' || message_seq",
  sync_relay_direct_upload_events: "user_id",
  sync_relay_direct_push_deliveries: "delivery_id",
};

function rowIds(storage: StorageContext): Record<string, string[]> {
  return Object.fromEntries(
    DIRECT_MESSAGE_TABLES.map((table) => [
      table,
      storage.db
        .prepare(`SELECT ${IDENTITY[table]} AS id FROM ${table} ORDER BY 1`)
        .all()
        .map((row) => String(row.id)),
    ]),
  );
}

function everyRow(storage: StorageContext): unknown {
  return Object.fromEntries(
    DIRECT_MESSAGE_TABLES.map((table) => [
      table,
      storage.db.prepare(`SELECT * FROM ${table} ORDER BY ${IDENTITY[table]}`).all(),
    ]),
  );
}

function deleteAccount(storage: StorageContext, userId: string): void {
  initializeAccountDeletion(storage, KEY);
  const { manifest } = fenceAccount(storage, KEY, userId, `${userId}@dohc.test`);
  purgeAccountRows(storage, userId, `${userId}@dohc.test`, manifest!);
}

it("never creates Direct message tables on a fresh relay, and deletes accounts there", async () => {
  const storage = (await testStorage()) as unknown as StorageContext;
  const leftovers = () =>
    storage.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE name LIKE 'sync_relay_direct%' OR name LIKE 'idx_%direct%'",
      )
      .all();
  expect(leftovers()).toEqual([]);
  expect(
    storage.db
      .prepare(
        `SELECT migration_id FROM sync_relay_migrations WHERE migration_id IN (${DIRECT_MESSAGE_MARKERS.map(() => "?").join(",")})`,
      )
      .all(...DIRECT_MESSAGE_MARKERS),
  ).toEqual([]);
  storage.db
    .prepare(
      "INSERT INTO sync_relay_workspaces (workspace_id, owner_user_id, created_at_ms) VALUES ('trip', 'ana', 0)",
    )
    .run();
  expect(() => deleteAccount(storage, "ana")).not.toThrow();
  expect(leftovers()).toEqual([]);
});

it("keeps every Direct message row and attachment byte on an old relay across reopening", async () => {
  const { path, storage } = await oldRelay();
  const before = everyRow(storage);
  expect(rowIds(storage).sync_relay_direct_messages).toEqual(["m1", "m2", "m3", "m4", "m5"]);
  closeTestStorage(storage as never);
  const again = reopenTestStorage(path) as unknown as StorageContext;
  expect(everyRow(again)).toEqual(before);
  const sent = again.db
    .prepare("SELECT content FROM sync_relay_direct_attachments WHERE attachment_id = 'a-sent'")
    .get();
  expect(new Uint8Array(sent!.content as Uint8Array)).toEqual(SENT);
  expect(
    again.db
      .prepare(
        "SELECT migration_id FROM sync_relay_migrations WHERE migration_id LIKE '%direct%' ORDER BY 1",
      )
      .all()
      .map((row) => row.migration_id),
  ).toEqual([...DIRECT_MESSAGE_MARKERS].sort());
});

it("drops a deleted account's Direct message alerts when it is fenced, before its rows are purged", async () => {
  const { storage } = await oldRelay();
  initializeAccountDeletion(storage, KEY);
  fenceAccount(storage, KEY, "ana", "ana@dohc.test");
  expect(rowIds(storage).sync_relay_direct_push_deliveries).not.toContain("d-from-ana");
  expect(rowIds(storage).sync_relay_direct_push_deliveries).not.toContain("d-to-ana");
});

it("removes exactly a deleted account's Direct message alerts, staged uploads, other rows, and unheld conversations", async () => {
  const { storage } = await oldRelay();
  const before = rowIds(storage);
  deleteAccount(storage, "ana");
  const after = rowIds(storage);
  const removed = Object.fromEntries(
    DIRECT_MESSAGE_TABLES.map((table) => [
      table,
      before[table]!.filter((id) => !after[table]!.includes(id)),
    ]),
  );
  expect(removed).toEqual({
    // c2 had only ana left; its messages, attachment and receipt go with it.
    sync_relay_direct_conversations: ["c2"],
    sync_relay_direct_people: ["c1:ana", "c2:ana"],
    sync_relay_direct_messages: ["m3", "m4"],
    sync_relay_direct_blocks: ["ana>ben", "ben>ana"],
    sync_relay_direct_revisions: ["ana"],
    sync_relay_direct_usage: ["ana"],
    // a-sent stays with ben, who received it.
    sync_relay_direct_attachments: ["a-gone", "a-staged-ana"],
    sync_relay_direct_attachment_usage: ["ana"],
    sync_relay_direct_message_attachment_receipts: ["c2:1"],
    sync_relay_direct_upload_events: ["ana"],
    sync_relay_direct_push_deliveries: ["d-from-ana", "d-to-ana"],
  });
  const sent = storage.db
    .prepare("SELECT content FROM sync_relay_direct_attachments WHERE attachment_id = 'a-sent'")
    .get();
  expect(new Uint8Array(sent!.content as Uint8Array)).toEqual(SENT);
});

it("never sends a queued Direct message alert, and still claims and leases workspace alerts", async () => {
  const { storage } = await oldRelay();
  // ana's queued Direct message alert is older than her workspace alert, so it would have gone first.
  storage.db
    .prepare(`INSERT INTO sync_relay_push_deliveries (delivery_id, workspace_id, thread_id, message_id,
      relay_seq, account_user_id, installation_id, generation, reason, state, attempts, created_at_ms,
      expires_at_ms, available_at_ms, sender_key)
      VALUES ('w-to-ana', 'trip', 't1', 'wm1', 1, 'ana', NULL, 1, 'mention', 'pending', 0, 10, ?, 0, 'user:ben')`)
    .run(NOW + PUSH_DELIVERY_EXPIRY_MS);
  const direct = () =>
    storage.db
      .prepare(
        "SELECT delivery_id, state, attempts, lease_token FROM sync_relay_direct_push_deliveries ORDER BY 1",
      )
      .all();
  const queued = direct();

  const claimed = claimPushDelivery(storage, NOW);
  expect(claimed).toMatchObject({ deliveryId: "w-to-ana", userId: "ana", reason: "mention" });
  expect(readPushLease(storage, claimed!, NOW)).toEqual({ noticeId: null });
  finishPushDelivery(storage, claimed!, "sent", NOW);

  expect(claimPushDelivery(storage, NOW)).toBeNull();
  expect(claimPushDelivery(storage, NOW, { native: false })).toBeNull();
  // Nothing is due: only the sent row's cleanup is ahead.
  expect(nextPushDeliveryAt(storage, NOW)).toBe(NOW + 2 * PUSH_DELIVERY_EXPIRY_MS);
  expect(direct()).toEqual(queued);
  expect(queued).toHaveLength(3);
});
