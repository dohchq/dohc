import {
  type FileParts,
  FilePartsError,
  MAX_PARTS,
  PART_BYTES,
  snapshotFileParts,
} from "./fileParts";
import type { SqliteDb } from "./types";

// Charge identifiers by UTF-8 length and integers at eight bytes each.
// A single parent charge covers the layout and all of its ordinals.
const layoutBytes = 64 + 3 * 8;
const ordinalBytes = 2 * 64 + 8;

/**
 * What large files need: each file's ordered parts, the uploads under way, and
 * the objects whose log names one. They exist only once a server has turned large
 * files on, and stay when it turns them off again.
 */
export function createLargeFileTables(db: SqliteDb): void {
  if (!db.isTransaction) throw new Error("Creating file layouts requires a transaction");
  if (!hasLargeFileTables(db)) createLayoutTables(db);
  db.exec(`CREATE TABLE IF NOT EXISTS sync_relay_large_file_outdated_ops (
      relay_seq INTEGER PRIMARY KEY REFERENCES sync_relay_log(relay_seq) ON DELETE CASCADE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS sync_relay_large_file_replacements (
      relay_seq INTEGER PRIMARY KEY REFERENCES sync_relay_log(relay_seq) ON DELETE CASCADE,
      replaced_path TEXT NOT NULL,
      replaced_sha256 TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS sync_relay_large_file_left_out_snapshots (
      relay_seq INTEGER NOT NULL REFERENCES sync_relay_log(relay_seq) ON DELETE CASCADE,
      ordinal INTEGER NOT NULL,
      PRIMARY KEY(relay_seq,ordinal)
    ) STRICT, WITHOUT ROWID`);
}

function createLayoutTables(db: SqliteDb): void {
  const workspaceBytes = "length(CAST(workspace_id AS BLOB))";
  db.exec(`
    CREATE TABLE sync_relay_file_layouts (
      workspace_id TEXT NOT NULL REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
      sha256 TEXT NOT NULL CHECK(length(sha256)=64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
      byte_length INTEGER NOT NULL CHECK(byte_length BETWEEN ${PART_BYTES + 1} AND ${MAX_PARTS * PART_BYTES}),
      created_at_ms INTEGER NOT NULL CHECK(created_at_ms>=0),
      storage_bytes INTEGER NOT NULL CHECK(storage_bytes =
        ${workspaceBytes} + ${layoutBytes} +
        ((byte_length + ${PART_BYTES - 1}) / ${PART_BYTES}) * (${workspaceBytes} + ${ordinalBytes})),
      PRIMARY KEY(workspace_id,sha256)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX sync_relay_file_layout_age ON sync_relay_file_layouts(workspace_id,created_at_ms,sha256);
    CREATE TABLE sync_relay_file_layout_parts (
      workspace_id TEXT NOT NULL,
      file_sha256 TEXT NOT NULL,
      ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 0 AND ${MAX_PARTS - 1}),
      part_sha256 TEXT NOT NULL CHECK(length(part_sha256)=64 AND part_sha256 NOT GLOB '*[^0-9a-f]*'),
      PRIMARY KEY(workspace_id,file_sha256,ordinal),
      FOREIGN KEY(workspace_id,file_sha256) REFERENCES sync_relay_file_layouts(workspace_id,sha256) ON DELETE CASCADE,
      FOREIGN KEY(workspace_id,part_sha256) REFERENCES sync_relay_blobs(workspace_id,sha256)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX sync_relay_file_layout_pins ON sync_relay_file_layout_parts(workspace_id,part_sha256);
    CREATE TRIGGER file_layout_usage_insert AFTER INSERT ON sync_relay_file_layouts BEGIN
      UPDATE sync_relay_workspace_usage SET usage_bytes=usage_bytes+NEW.storage_bytes WHERE workspace_id=NEW.workspace_id;
    END;
    CREATE TRIGGER file_layout_usage_delete AFTER DELETE ON sync_relay_file_layouts BEGIN
      UPDATE sync_relay_workspace_usage SET usage_bytes=usage_bytes-OLD.storage_bytes WHERE workspace_id=OLD.workspace_id;
    END;
    CREATE TRIGGER file_layout_immutable BEFORE UPDATE ON sync_relay_file_layouts
      WHEN NEW.workspace_id<>OLD.workspace_id OR NEW.sha256<>OLD.sha256 OR NEW.byte_length<>OLD.byte_length
        OR NEW.storage_bytes<>OLD.storage_bytes OR NEW.created_at_ms<OLD.created_at_ms
      BEGIN SELECT RAISE(ABORT,'Invalid file layout change'); END;
    CREATE TABLE sync_relay_file_uploads (
      workspace_id TEXT NOT NULL REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
      object_id TEXT NOT NULL,
      version_id TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      byte_length INTEGER NOT NULL,
      stored_bytes INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY(workspace_id,object_id,version_id)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX sync_relay_file_upload_age ON sync_relay_file_uploads(workspace_id,updated_at_ms);
    CREATE TABLE sync_relay_large_file_objects (
      workspace_id TEXT NOT NULL REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
      object_id TEXT NOT NULL,
      PRIMARY KEY(workspace_id,object_id)
    ) STRICT, WITHOUT ROWID;
  `);
}

/** Whether this database ever had large files turned on. Only opening it can change that. */
export function hasLargeFileTables(db: SqliteDb): boolean {
  return (
    db.prepare("SELECT 1 FROM sqlite_schema WHERE name='sync_relay_file_layouts'").get() !==
    undefined
  );
}

/** Read the ordered index in one snapshot. Readers must still verify the bodies. */
export function readFileLayout(
  db: SqliteDb,
  workspaceId: string,
  sha256: string,
): FileParts | null {
  if (!db.isTransaction) throw new Error("Reading a file layout requires a transaction");
  const row = db
    .prepare(`SELECT byte_length FROM sync_relay_file_layouts
    WHERE workspace_id=? AND sha256=?`)
    .get(workspaceId, sha256);
  if (!row) return null;
  const parts = db
    .prepare(`SELECT ordinal, part_sha256 FROM sync_relay_file_layout_parts
    WHERE workspace_id=? AND file_sha256=? ORDER BY ordinal LIMIT ${MAX_PARTS + 1}`)
    .all(workspaceId, sha256);
  const partSha256s = parts.map((part, i) => {
    if (part.ordinal !== i || typeof part.part_sha256 !== "string")
      throw new FilePartsError("corrupt", "Invalid stored file ordinal");
    return part.part_sha256;
  });
  try {
    return snapshotFileParts(workspaceId, {
      sha256,
      byteLength: Number(row.byte_length),
      partSha256s,
    });
  } catch (error) {
    if (error instanceof FilePartsError)
      throw new FilePartsError("corrupt", "Invalid stored file layout");
    throw error;
  }
}

/** What pinning this file adds to its workspace's usage, besides the parts themselves. */
export function fileLayoutBytes(workspaceId: string, file: FileParts): number {
  const workspaceBytes = Buffer.byteLength(workspaceId);
  return workspaceBytes + layoutBytes + file.partSha256s.length * (workspaceBytes + ordinalBytes);
}

/** Pins a file whose parts this transaction verified, until an operation that names it keeps it. */
export function pinFileLayoutInTransaction(
  db: SqliteDb,
  workspaceId: string,
  file: FileParts,
  nowMs: number,
): void {
  if (!db.isTransaction) throw new Error("Pinning a file layout requires a transaction");
  db.prepare(`INSERT INTO sync_relay_file_layouts
    (workspace_id,sha256,byte_length,created_at_ms,storage_bytes) VALUES (?,?,?,?,?)`).run(
    workspaceId,
    file.sha256,
    file.byteLength,
    nowMs,
    fileLayoutBytes(workspaceId, file),
  );
  const insert = db.prepare(`INSERT INTO sync_relay_file_layout_parts
    (workspace_id,file_sha256,ordinal,part_sha256) VALUES (?,?,?,?)`);
  for (const [i, id] of file.partSha256s.entries()) insert.run(workspaceId, file.sha256, i, id);
}

/** Restarts a pinned file's grace, so collection cannot take it before an operation names it. */
export function renewFileLayoutInTransaction(
  db: SqliteDb,
  workspaceId: string,
  sha256: string,
  nowMs: number,
): void {
  db.prepare(`UPDATE sync_relay_file_layouts SET created_at_ms=?
    WHERE workspace_id=? AND sha256=? AND created_at_ms<?`).run(nowMs, workspaceId, sha256, nowMs);
}
