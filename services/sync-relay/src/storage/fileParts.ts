import { createHash } from "node:crypto";
import { sha256Hex } from "@dohc/workspace-core/hash";
import { parseWorkspaceId } from "../requestInputs";
import { isCanonicalBlobSha } from "./blobLogRoots";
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
    readonly reason: "invalid" | "missing" | "corrupt",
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

function inspectParts(db: SqliteDb, workspaceId: string, input: FileParts) {
  if (!db.isTransaction) throw new Error("File parts require a relay transaction");
  const { sha256, byteLength, partSha256s: ordered } = snapshotFileParts(workspaceId, input);
  const lengths = new Map<string, number>();
  for (const [i, id] of ordered.entries())
    lengths.set(id, Math.min(PART_BYTES, byteLength - i * PART_BYTES));
  // The blob table is not STRICT. Check all rows before renewing any or
  // bringing a body into memory. Repeat PUTs cannot repair an existing row.
  const metadata = db.prepare(`SELECT
    CASE WHEN typeof(content)='blob' AND typeof(byte_length)='integer'
      AND typeof(created_at_ms)='integer'
      THEN CASE WHEN length(content)=byte_length THEN byte_length END END AS bytes
    FROM sync_relay_blobs WHERE workspace_id=? AND sha256=?`);
  const missing: string[] = [];
  const present: string[] = [];
  for (const [id, length] of lengths) {
    const row = metadata.get(workspaceId, id);
    if (!row) missing.push(id);
    else if (row.bytes === null)
      throw new FilePartsError("corrupt", "Inconsistent stored part metadata");
    else if (row.bytes !== length)
      throw new FilePartsError("invalid", "Part length does not match the file");
    else present.push(id);
  }
  return { sha256, ordered, lengths, present, missing };
}

/** Renew existing parts for a resume. Grace may expire again, even immediately. */
export function stageFilePartsInTransaction(
  db: SqliteDb,
  workspaceId: string,
  input: FileParts,
  nowMs: number,
): string[] {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0)
    throw new FilePartsError("invalid", "Invalid relay time");
  const { present, missing } = inspectParts(db, workspaceId, input);
  const renew = db.prepare(`UPDATE sync_relay_blobs SET created_at_ms=?
    WHERE workspace_id=? AND sha256=? AND created_at_ms < ?`);
  for (const id of present) renew.run(nowMs, workspaceId, id, nowMs);
  return missing;
}

/** The caller must pin the verified parts in this same write transaction. */
export function verifyFilePartsInTransaction(
  db: SqliteDb,
  workspaceId: string,
  input: FileParts,
): void {
  const { sha256, ordered, lengths, missing } = inspectParts(db, workspaceId, input);
  if (missing.length)
    throw new FilePartsError("missing", "Stage the file again to upload missing parts");
  const read = db.prepare("SELECT content FROM sync_relay_blobs WHERE workspace_id=? AND sha256=?");
  const whole = createHash("sha256");
  for (const id of ordered) {
    const content = read.get(workspaceId, id)?.content;
    if (
      !(content instanceof Uint8Array) ||
      content.byteLength !== lengths.get(id) ||
      sha256Hex(content) !== id
    )
      throw new FilePartsError("corrupt", "Stored part failed verification");
    whole.update(content);
  }
  if (whole.digest("hex") !== sha256)
    throw new FilePartsError("invalid", "Ordered parts do not match the file digest");
}
