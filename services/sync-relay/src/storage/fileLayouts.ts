import { assertContentQuota } from "./accountPlans";
import type { StorageContext } from "./context";
import {
  type FileParts,
  FilePartsError,
  MAX_PARTS,
  PART_BYTES,
  snapshotFileParts,
  verifyFilePartsInTransaction,
} from "./fileParts";
import type { SqliteDb } from "./types";

// Charge identifiers by UTF-8 length and integers at eight bytes each.
// A single parent charge covers the layout and all of its ordinals.
const layoutBytes = 64 + 3 * 8;
const ordinalBytes = 2 * 64 + 8;

/** Deliberately absent from relay startup until recovery and compatibility are ready. */
export function createFileLayoutTables(db: SqliteDb): void {
  if (!db.isTransaction) throw new Error("Creating file layouts requires a transaction");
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
  `);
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

/** Pin a verified file until the referencing operation can take over retention. */
export function completeFileLayout(
  storage: StorageContext,
  workspaceId: string,
  input: FileParts,
  nowMs: number,
): void {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0)
    throw new FilePartsError("invalid", "Invalid relay time");
  const file = snapshotFileParts(workspaceId, input);
  const { db } = storage;
  storage.tx(() => {
    if (!db.prepare("SELECT 1 FROM sync_relay_workspaces WHERE workspace_id=?").get(workspaceId))
      throw new FilePartsError("invalid", "Unknown file workspace");
    const previous = readFileLayout(db, workspaceId, file.sha256);
    const workspaceBytes = Buffer.byteLength(workspaceId);
    const charge =
      workspaceBytes + layoutBytes + file.partSha256s.length * (workspaceBytes + ordinalBytes);
    if (!previous) assertContentQuota(storage, workspaceId, charge);
    else if (
      previous.byteLength !== file.byteLength ||
      previous.partSha256s.some((id, i) => id !== file.partSha256s[i])
    )
      throw new FilePartsError("invalid", "File parts do not match the existing layout");

    // Even an identical retry must not confirm damaged bytes.
    verifyFilePartsInTransaction(db, workspaceId, file);
    if (previous) {
      db.prepare(`UPDATE sync_relay_file_layouts SET created_at_ms=?
        WHERE workspace_id=? AND sha256=? AND created_at_ms<?`).run(
        nowMs,
        workspaceId,
        file.sha256,
        nowMs,
      );
      return;
    }
    db.prepare(`INSERT INTO sync_relay_file_layouts
      (workspace_id,sha256,byte_length,created_at_ms,storage_bytes) VALUES (?,?,?,?,?)`).run(
      workspaceId,
      file.sha256,
      file.byteLength,
      nowMs,
      charge,
    );
    const insert = db.prepare(`INSERT INTO sync_relay_file_layout_parts
      (workspace_id,file_sha256,ordinal,part_sha256) VALUES (?,?,?,?)`);
    for (const [i, id] of file.partSha256s.entries()) insert.run(workspaceId, file.sha256, i, id);
  });
}
