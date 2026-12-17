import type { SqliteDb } from "./types";

// Direct messages between two accounts were removed. A relay that ran them still held their tables, rows and
// attachment bytes, which nothing could read or delete. This step deletes them and overwrites every free page, so
// those words and bytes leave the database file, including copies freed before this release.

/** Children before the tables they reference, so dropping one never runs a cascading delete. */
const TABLES = [
  "sync_relay_direct_push_deliveries",
  "sync_relay_direct_message_attachment_receipts",
  "sync_relay_direct_attachments",
  "sync_relay_direct_people",
  "sync_relay_direct_messages",
  "sync_relay_direct_conversations",
  "sync_relay_direct_blocks",
  "sync_relay_direct_revisions",
  "sync_relay_direct_usage",
  "sync_relay_direct_attachment_usage",
  "sync_relay_direct_upload_events",
];
// The old markers stay on every relay: a release from before the removal then refuses to start
// ("direct message schema is missing or damaged") instead of creating the tables again.
const MARKERS = [
  "direct-messages-v1",
  "direct-messages-v2",
  "push-direct-deliveries-v1",
  "direct-messages-removed-v1",
];
/** Holds the free pages while they are overwritten. While it exists, the overwrite is unfinished. */
const FILL = "sync_relay_direct_message_erasure";
const FILL_PAGES = 16_384;

const exists = (db: SqliteDb, table: string) =>
  db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table) !==
  undefined;

/** Runs at every start. It writes only on a relay that still holds Direct messages or stopped partway. */
export function removeDirectMessages(
  db: SqliteDb,
  write: <T>(operation: () => T) => T,
): { zeroedBytes: number } | undefined {
  const marked = () =>
    MARKERS.every((marker) =>
      db.prepare("SELECT 1 FROM sync_relay_migrations WHERE migration_id = ?").get(marker),
    );
  if (!TABLES.some((table) => exists(db, table)) && !exists(db, FILL)) {
    if (!marked()) write(() => mark(db));
    return undefined;
  }
  // Dropping the tables and creating the fill table commit together, so a restart finishes the overwrite.
  write(() => {
    for (const table of TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`);
    db.exec(`CREATE TABLE IF NOT EXISTS ${FILL} (zeros BLOB NOT NULL) STRICT`);
  });
  const pageSize = Number(db.prepare("PRAGMA page_size").get()!.page_size);
  const fill = db.prepare(`INSERT INTO ${FILL} VALUES (zeroblob(?))`);
  let zeroedBytes = 0;
  // Taking a free page for a row of zeros overwrites all of it. One chunk per write keeps the
  // write-ahead log small and lets requests wait for one chunk at most.
  for (;;) {
    const free = Number(db.prepare("PRAGMA freelist_count").get()!.freelist_count);
    if (free === 0) break;
    const pages = Math.min(free, FILL_PAGES);
    // A page or two of every row holds its record, not the zeros.
    write(() => fill.run(Math.max(1, pages - 2) * (pageSize - 4)));
    zeroedBytes += pages * pageSize;
    db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  }
  write(() => {
    db.exec(`DROP TABLE ${FILL}`);
    mark(db);
  });
  db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  return { zeroedBytes };
}

function mark(db: SqliteDb): void {
  const insert = db.prepare(
    "INSERT OR IGNORE INTO sync_relay_migrations (migration_id, completed_at_ms) VALUES (?, ?)",
  );
  for (const marker of MARKERS) insert.run(marker, Date.now());
}
