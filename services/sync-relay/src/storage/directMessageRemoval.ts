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
    if (marked()) return undefined;
    // A start that dropped the fill table may have failed before its zeros reached the database file.
    checkpoint(db);
    write(() => mark(db));
    return undefined;
  }
  // With secure_delete on, a page SQLite takes for a table is cleared in full and a page it frees is
  // overwritten. Without it, a reused page keeps whatever bytes it held before.
  const previous = ["OFF", "ON", "FAST"][
    Number(db.prepare("PRAGMA secure_delete").get()!.secure_delete)
  ];
  const zeroing = <T>(operation: () => T): T => {
    db.exec("PRAGMA secure_delete = ON");
    try {
      return operation();
    } finally {
      db.exec(`PRAGMA secure_delete = ${previous}`);
    }
  };
  // The fill table exists before any table is dropped, so a restart finishes the overwrite. Creating it
  // zeroes its root and any schema page it splits onto.
  zeroing(() =>
    write(() => db.exec(`CREATE TABLE IF NOT EXISTS ${FILL} (zeros BLOB NOT NULL) STRICT`)),
  );
  write(() => {
    for (const table of TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`);
  });
  const pageSize = Number(db.prepare("PRAGMA page_size").get()!.page_size);
  const fill = db.prepare(`INSERT INTO ${FILL} VALUES (zeroblob(?))`);
  const freePages = () => Number(db.prepare("PRAGMA freelist_count").get()!.freelist_count);
  let zeroedBytes = 0;
  // Each row of zeros takes free pages from the free list and writes over them. One chunk per write
  // keeps the write-ahead log small.
  for (let free = freePages(); free > 0;) {
    // A page or two of every row holds its record, not the zeros.
    write(() => fill.run(Math.max(1, Math.min(free, FILL_PAGES) - 2) * (pageSize - 4)));
    checkpoint(db);
    const left = freePages();
    zeroedBytes += (free - left) * pageSize;
    free = left;
  }
  // The zeros reach the database file before the fill table goes, so a failed start finishes next time.
  checkpoint(db);
  // A row of zeros leaves part of some pages unwritten: the fill table's own pages and the end of each
  // row's last page. Deleting the rows with secure_delete on overwrites every page they held.
  zeroing(() => {
    const next = db.prepare(`SELECT rowid AS id FROM ${FILL} LIMIT 1`);
    const remove = db.prepare(`DELETE FROM ${FILL} WHERE rowid = ?`);
    for (let row = next.get(); row; row = next.get()) {
      const id = row.id;
      write(() => remove.run(id));
      checkpoint(db);
    }
    write(() => db.exec(`DROP TABLE ${FILL}`));
  });
  // The markers go in only once every zero is in the database file; until then a start retries.
  checkpoint(db);
  write(() => mark(db));
  return { zeroedBytes };
}

/** Copies the write-ahead log into the database file and empties it, or fails while a reader holds older pages. */
function checkpoint(db: SqliteDb): void {
  const result = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  if (Number(result?.busy) !== 0)
    throw new Error(
      "could not finish deleting stored Direct messages: another connection is reading the relay database. Close it and start the relay again; the deletion resumes",
    );
}

function mark(db: SqliteDb): void {
  const insert = db.prepare(
    "INSERT OR IGNORE INTO sync_relay_migrations (migration_id, completed_at_ms) VALUES (?, ?)",
  );
  for (const marker of MARKERS) insert.run(marker, Date.now());
}
