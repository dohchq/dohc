import { readFileSync, existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import {
  fenceAccount,
  initializeAccountDeletion,
  purgeAccountRows,
} from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import {
  closeTestStorage,
  closeTestStorages,
  reopenTestStorage,
  storagePath,
  testStorage,
} from "./testing";
import {
  DIRECT_MESSAGE_MARKERS,
  DIRECT_MESSAGES_V1,
  DIRECT_MESSAGES_V2,
  DIRECT_PUSH_DELIVERIES_V1,
} from "./testing/fixtures/directMessageTables";

// Direct messages were removed. Starting this relay deletes every table they left on a relay that ran them,
// and overwrites every free page so their words and attachment bytes leave the database file.

afterEach(closeTestStorages);

const KEY = "account-deletion-key-at-least-32-bytes";
const SECRET = Buffer.from("ana's private photo, sent only to ben");
const SECRET_TEXT = "a private word for ben";
const MARKERS = [...DIRECT_MESSAGE_MARKERS, "direct-messages-removed-v1"].sort();

function seed(db: DatabaseSync): void {
  db.exec(`INSERT INTO sync_relay_workspaces (workspace_id, owner_user_id, created_at_ms) VALUES ('trip', 'ana', 0), ('home', 'ben', 0);
    INSERT INTO sync_relay_blobs (workspace_id, sha256, byte_length, content) VALUES ('home', '${"b".repeat(64)}', 5, X'0102030405');`);
  db.prepare(`INSERT INTO sync_relay_push_subscriptions (kind, account_user_id, session_id,
    apns_token, apns_environment, apns_topic, generation, created_at_ms, updated_at_ms, expires_at_ms)
    VALUES ('apns', 'ben', 'phone-ben', ?, 'sandbox', 'test.dohc', 1, 0, 0, 9999999999999)`).run(
    "b".repeat(64),
  );
  db.exec(`INSERT INTO sync_relay_direct_conversations VALUES ('c1', '["ana","ben"]', 0, 1);
    INSERT INTO sync_relay_direct_people VALUES ('c1', 'ana', 0), ('c1', 'ben', 0);
    INSERT INTO sync_relay_direct_blocks VALUES ('ben', 'dan', 0);
    INSERT INTO sync_relay_direct_revisions VALUES ('ana', 1);
    INSERT INTO sync_relay_direct_usage VALUES ('ana', 100);
    INSERT INTO sync_relay_direct_attachment_usage VALUES ('ana', ${SECRET.length});
    INSERT INTO sync_relay_direct_upload_events (user_id, created_at_ms) VALUES ('ana', 0);`);
  db.prepare("INSERT INTO sync_relay_direct_messages VALUES ('c1', 1, 'm1', 'ana', ?, 0)").run(
    SECRET_TEXT,
  );
  // Photos large enough to spill onto overflow pages. Sending one rewrote its staged row, as the relay did,
  // which freed the staged copy's pages with the bytes still on them; a deleted upload freed its pages too.
  const stage = db.prepare(`INSERT INTO sync_relay_direct_attachments
    VALUES (?, 'ana', NULL, NULL, 0, 'a.png', 'image/png', ?, ?, 0, ?, 0, 5)`);
  const photo = Buffer.concat([SECRET, Buffer.alloc(20_000, 7), SECRET]);
  for (const id of ["a-sent", "a-staged", "a-deleted"])
    stage.run(id, photo.length, "0".repeat(64), photo);
  db.exec(`UPDATE sync_relay_direct_attachments SET conversation_id = 'c1', message_seq = 1, position = 0,
      expires_at_ms = NULL WHERE attachment_id = 'a-sent';
    DELETE FROM sync_relay_direct_attachments WHERE attachment_id = 'a-deleted';`);
  db.exec(`INSERT INTO sync_relay_direct_message_attachment_receipts VALUES ('c1', 1, '["a-sent"]');
    INSERT INTO sync_relay_direct_push_deliveries (delivery_id, conversation_id, seq, message_id, account_user_id,
      generation, state, attempts, created_at_ms, expires_at_ms, available_at_ms, sender_key)
      VALUES ('d1', 'c1', 1, 'm1', 'ben', 1, 'pending', 0, 0, 9999999999999, 0, 'user:ana');`);
}

/** A relay that ran Direct messages, as it was before this release first opened it. */
async function oldRelayFile(): Promise<string> {
  const fresh = await testStorage();
  const path = storagePath(fresh);
  closeTestStorage(fresh);
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true });
  try {
    // This release marks a fresh relay; one that ran Direct messages had only their markers.
    db.exec("DELETE FROM sync_relay_migrations WHERE migration_id = 'direct-messages-removed-v1'");
    for (const sql of [...DIRECT_MESSAGES_V1, ...DIRECT_MESSAGES_V2, ...DIRECT_PUSH_DELIVERIES_V1])
      db.exec(sql);
    for (const marker of DIRECT_MESSAGE_MARKERS)
      db.prepare("INSERT OR REPLACE INTO sync_relay_migrations VALUES (?, 0)").run(marker);
    seed(db);
  } finally {
    db.close();
  }
  return path;
}

const directSchema = (db: DatabaseSync | StorageContext["db"]) =>
  db
    .prepare(
      "SELECT type, name FROM sqlite_schema WHERE name LIKE 'sync_relay_direct%' OR name LIKE 'idx_%direct%' ORDER BY name",
    )
    .all();

const markers = (db: StorageContext["db"]) =>
  db
    .prepare(
      "SELECT migration_id FROM sync_relay_migrations WHERE migration_id LIKE 'direct-%' OR migration_id LIKE 'push-direct-%' ORDER BY 1",
    )
    .all()
    .map((row) => String(row.migration_id));

/** Every row of every table except the Direct message tables and the migration list. */
function otherRows(db: DatabaseSync | StorageContext["db"]): Record<string, unknown[]> {
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'sync_relay_direct%' AND name <> 'sync_relay_migrations' ORDER BY name",
    )
    .all()
    .map((row) => String(row.name));
  return Object.fromEntries(
    tables.map((table) => [table, db.prepare(`SELECT * FROM "${table}" ORDER BY 1`).all()]),
  );
}

const fileHolds = (path: string, needle: Buffer) =>
  [path, `${path}-wal`].some((file) => existsSync(file) && readFileSync(file).includes(needle));

function deleteAccount(storage: StorageContext, userId: string): void {
  initializeAccountDeletion(storage, KEY);
  const { manifest } = fenceAccount(storage, KEY, userId, `${userId}@dohc.test`);
  purgeAccountRows(storage, userId, `${userId}@dohc.test`, manifest!);
}

it("deletes every Direct message table, row and attachment byte when an old relay starts", async () => {
  const path = await oldRelayFile();
  const old = new DatabaseSync(path);
  const oldSchema = directSchema(old);
  const before = otherRows(old);
  old.close();
  expect(oldSchema).toHaveLength(20);
  expect(fileHolds(path, SECRET)).toBe(true);
  expect(fileHolds(path, Buffer.from(SECRET_TEXT))).toBe(true);

  const storage = reopenTestStorage(path) as unknown as StorageContext;
  expect(directSchema(storage.db)).toEqual([]);
  // The old markers stay, so an older relay refuses to start instead of creating empty tables again.
  expect(markers(storage.db)).toEqual(MARKERS);
  expect(otherRows(storage.db)).toEqual(before);
  expect(storage.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(storage.db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  closeTestStorage(storage as never);
  expect(fileHolds(path, SECRET)).toBe(false);
  expect(fileHolds(path, Buffer.from(SECRET_TEXT))).toBe(false);

  const again = reopenTestStorage(path) as unknown as StorageContext;
  expect(() => deleteAccount(again, "ana")).not.toThrow();
  expect(
    again.db.prepare("SELECT workspace_id FROM sync_relay_workspaces ORDER BY 1").all(),
  ).toEqual([{ workspace_id: "home" }]);
  expect(() => deleteAccount(again, "ben")).not.toThrow();
  expect(again.db.prepare("SELECT count(*) AS n FROM sync_relay_workspaces").get()).toEqual({
    n: 0,
  });
});

it("changes nothing the second time the relay starts", async () => {
  const path = await oldRelayFile();
  closeTestStorage(reopenTestStorage(path));
  const db = new DatabaseSync(path);
  const schema = db.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY name").all();
  const migrations = db.prepare("SELECT * FROM sync_relay_migrations ORDER BY 1").all();
  const rows = otherRows(db);
  db.close();

  const again = reopenTestStorage(path) as unknown as StorageContext;
  expect(again.db.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY name").all()).toEqual(
    schema,
  );
  expect(again.db.prepare("SELECT * FROM sync_relay_migrations ORDER BY 1").all()).toEqual(
    migrations,
  );
  expect(otherRows(again.db)).toEqual(rows);
});

it("finishes overwriting free pages after a restart that stopped it partway", async () => {
  const path = await oldRelayFile();
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true });
  // As the first start leaves it if it stops after dropping the tables: their pages free, bytes still on them.
  db.exec(`DROP TABLE sync_relay_direct_push_deliveries; DROP TABLE sync_relay_direct_message_attachment_receipts;
    DROP TABLE sync_relay_direct_attachments; DROP TABLE sync_relay_direct_people;
    DROP TABLE sync_relay_direct_messages; DROP TABLE sync_relay_direct_conversations;
    DROP TABLE sync_relay_direct_blocks; DROP TABLE sync_relay_direct_revisions; DROP TABLE sync_relay_direct_usage;
    DROP TABLE sync_relay_direct_attachment_usage; DROP TABLE sync_relay_direct_upload_events;
    CREATE TABLE sync_relay_direct_message_erasure (zeros BLOB NOT NULL) STRICT;
    INSERT INTO sync_relay_direct_message_erasure VALUES (zeroblob(10));`);
  db.close();
  expect(fileHolds(path, SECRET)).toBe(true);

  const storage = reopenTestStorage(path) as unknown as StorageContext;
  expect(directSchema(storage.db)).toEqual([]);
  expect(markers(storage.db)).toEqual(MARKERS);
  closeTestStorage(storage as never);
  expect(fileHolds(path, SECRET)).toBe(false);
});

it("creates no Direct message tables on a fresh relay, keeps older releases off it, and deletes accounts there", async () => {
  const storage = (await testStorage()) as unknown as StorageContext;
  expect(directSchema(storage.db)).toEqual([]);
  expect(markers(storage.db)).toEqual(MARKERS);
  storage.db
    .prepare(
      "INSERT INTO sync_relay_workspaces (workspace_id, owner_user_id, created_at_ms) VALUES ('trip', 'ana', 0)",
    )
    .run();
  expect(() => deleteAccount(storage, "ana")).not.toThrow();
  expect(storage.db.prepare("SELECT count(*) AS n FROM sync_relay_workspaces").get()).toEqual({
    n: 0,
  });
  const path = storagePath(storage as never);
  closeTestStorage(storage as never);
  const again = reopenTestStorage(path) as unknown as StorageContext;
  expect(directSchema(again.db)).toEqual([]);
  expect(markers(again.db)).toEqual(MARKERS);
});
