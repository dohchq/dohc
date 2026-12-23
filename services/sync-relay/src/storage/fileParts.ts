import { createHash } from "node:crypto";
import { sha256Hex } from "@dohc/workspace-core/hash";
import { parseWorkspaceId } from "../requestInputs";
import { isCanonicalBlobSha } from "./blobLogRoots";
import type { StorageContext } from "./context";
import type { SqliteDb } from "./types";

// Bound the work of one transaction. This does not change file admission.
export const PART_BYTES = 1024 * 1024;
export const MAX_PARTS = 64;

export type FileParts = {
  readonly sha256: string;
  readonly byteLength: number;
  readonly partSha256s: readonly string[];
};

export class FilePartsError extends Error {
  constructor(
    readonly reason: "invalid" | "corrupt",
    message: string,
  ) {
    super(message);
    this.name = "FilePartsError";
  }
}

export function snapshotFileParts(workspaceId: string, input: FileParts): FileParts {
  try {
    parseWorkspaceId(workspaceId);
  } catch {
    throw new FilePartsError("invalid", "Invalid file workspace");
  }
  if (!input || typeof input !== "object") throw new FilePartsError("invalid", "Invalid file");
  const { sha256, byteLength, partSha256s } = input;
  if (!Number.isSafeInteger(byteLength))
    throw new FilePartsError("invalid", "File length must be a safe integer in bytes");
  if (byteLength <= PART_BYTES)
    throw new FilePartsError("invalid", "A multipart file requires at least two parts");
  if (byteLength > MAX_PARTS * PART_BYTES)
    throw new FilePartsError(
      "invalid",
      `File uses ${byteLength} bytes, limit ${MAX_PARTS * PART_BYTES} bytes`,
    );
  if (typeof sha256 !== "string" || !isCanonicalBlobSha(sha256) || !Array.isArray(partSha256s))
    throw new FilePartsError("invalid", "Invalid file digest or part list");
  if (partSha256s.length > MAX_PARTS)
    throw new FilePartsError(
      "invalid",
      `File uses ${partSha256s.length} parts, limit ${MAX_PARTS} parts`,
    );
  const count = Math.ceil(byteLength / PART_BYTES);
  if (partSha256s.length !== count)
    throw new FilePartsError("invalid", "Part count does not match file length");

  const ordered: string[] = [];
  for (let i = 0; i < count; i++) {
    const id = Object.hasOwn(partSha256s, i) ? partSha256s[i] : undefined;
    if (typeof id !== "string" || !isCanonicalBlobSha(id))
      throw new FilePartsError("invalid", "Invalid part digest");
    if (i === count - 1 && byteLength % PART_BYTES !== 0 && ordered.includes(id))
      throw new FilePartsError("invalid", "One part cannot have two lengths");
    ordered.push(id);
  }

  return Object.freeze({ sha256, byteLength, partSha256s: Object.freeze(ordered) });
}

const partBody = (db: SqliteDb, workspaceId: string, id: string): Uint8Array | null => {
  const content = db
    .prepare("SELECT content FROM sync_relay_blobs WHERE workspace_id=? AND sha256=?")
    .get(workspaceId, id)?.content;
  return content instanceof Uint8Array && sha256Hex(content) === id ? content : null;
};

/**
 * The parts of a checked file still to upload. It reads lengths, not bytes:
 * `damagedFileParts` checks those before a file counts as stored.
 */
export function missingFileParts(
  db: SqliteDb,
  workspaceId: string,
  { byteLength, partSha256s }: FileParts,
): string[] {
  const lengths = new Map<string, number>();
  for (const [i, id] of partSha256s.entries())
    lengths.set(id, Math.min(PART_BYTES, byteLength - i * PART_BYTES));
  const stored = db.prepare(`SELECT
    CASE WHEN typeof(content)='blob' AND length(content)=byte_length THEN byte_length END AS bytes
    FROM sync_relay_blobs WHERE workspace_id=? AND sha256=?`);
  const missing: string[] = [];
  for (const [id, length] of lengths) {
    const row = stored.get(workspaceId, id);
    if (row?.bytes === length) continue;
    const body = row && partBody(db, workspaceId, id);
    if (body && body.byteLength !== length)
      throw new FilePartsError("invalid", "Part length does not match the file");
    missing.push(id);
  }
  return missing;
}

/**
 * Restarts the grace of parts already stored, so they outlast the upload of the
 * rest. Only parts past half their grace, and one per turn: each renewal writes
 * the part's whole row again. A part collected in between is asked for next time.
 */
export async function renewFileParts(
  storage: StorageContext,
  workspaceId: string,
  partSha256s: Iterable<string>,
  nowMs: number,
  guard: () => void = () => {},
): Promise<void> {
  const before = nowMs - storage.options.blobGraceMs / 2;
  const aged = storage.db.prepare(`SELECT 1 FROM sync_relay_blobs
    WHERE workspace_id=? AND sha256=? AND created_at_ms < ?`);
  const renew = storage.db.prepare(`UPDATE sync_relay_blobs SET created_at_ms=?
    WHERE workspace_id=? AND sha256=? AND created_at_ms < ?`);
  for (const id of new Set(partSha256s)) {
    guard();
    if (!aged.get(workspaceId, id, before)) continue;
    storage.quietTx(() => {
      guard();
      renew.run(nowMs, workspaceId, id, before);
    });
    await nextTurn();
  }
}

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Reads every part and answers the ones whose stored bytes don't match, so the
 * caller uploads them again. Throws if the parts are sound but make another file.
 * One part is read per turn: a whole file in one turn would hold up every other
 * request. Stored bytes only change by being repaired or removed, so the caller
 * need only find the parts still there when it pins the file.
 */
export async function damagedFileParts(
  db: SqliteDb,
  workspaceId: string,
  file: FileParts,
  guard: () => void = () => {},
): Promise<string[]> {
  const damaged = new Set<string>();
  const whole = createHash("sha256");
  for (const id of file.partSha256s) {
    guard();
    const content = partBody(db, workspaceId, id);
    if (content) whole.update(content);
    else damaged.add(id);
    await nextTurn();
  }
  if (damaged.size === 0 && whole.digest("hex") !== file.sha256)
    throw new FilePartsError("invalid", "Ordered parts do not match the file digest");
  return [...damaged];
}
