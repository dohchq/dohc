import { relayError } from "../errors";
import { assertContentQuota } from "./accountPlans";
import type { StorageContext } from "./context";
import {
  fileLayoutBytes,
  hasLargeFileTables,
  pinFileLayoutInTransaction,
  readFileLayout,
  renewFileLayoutInTransaction,
} from "./fileLayouts";
import {
  type FileParts,
  FilePartsError,
  PART_BYTES,
  damagedFileParts,
  missingFileParts,
  renewFileParts,
  snapshotFileParts,
} from "./fileParts";
import type { SqliteDb } from "./types";

/** Room an upload leaves for the operation that will name it. */
const OPERATION_ROOM_BYTES = 1024 * 1024;
const UPLOAD_SHOWN_MS = 24 * 60 * 60 * 1000;
const MAX_UPLOADS = 1_000;

export interface LargeFileUpload {
  objectId: string;
  versionId: string;
  sha256: string;
  byteLength: number;
  /** How much of the file is stored here so far. */
  storedBytes: number;
  updatedAtMs: number;
}

/** Files over the ordinary upload limit, stored and served in 1 MiB parts. */
export interface LargeFiles {
  /** Whether this server takes new ones. It serves the ones it has either way. */
  readonly accepted: boolean;
  /** Whether it may have some, because it takes them now or once did. */
  readonly present: boolean;
  /**
   * The parts still to upload for this file. An empty answer means the server
   * has checked every byte and keeps the file, so an operation may name it.
   */
  store(input: {
    workspaceId: string;
    objectId: string;
    versionId: string;
    file: FileParts;
    nowMs: number;
    /** Checks the caller's access again before the file is kept. */
    guard?: () => void;
  }): Promise<string[]>;
  uploads(workspaceId: string, nowMs: number): LargeFileUpload[];
  parts(workspaceId: string, sha256: string): FileParts | null;
  part(workspaceId: string, sha256: string, ordinal: number): Uint8Array | null;
  /** The given digests stored here in parts. */
  stored(workspaceId: string, sha256s: Iterable<string>): Set<string>;
  /** Refuses a reader that can't read parts, once this home's log names a large file. */
  refuseOldReader(workspaceId: string): void;
}

const partLength = (file: FileParts, i: number): number =>
  Math.min(PART_BYTES, file.byteLength - i * PART_BYTES);

export function createLargeFiles(storage: StorageContext, accepted: boolean): LargeFiles {
  const { db } = storage;
  const present = hasLargeFileTables(db);
  return {
    accepted,
    present,
    async store(input) {
      if (!accepted) throw relayError("not_found");
      const { workspaceId, nowMs } = input;
      const file = snapshotFileParts(workspaceId, input.file);
      const stage = (): string[] | "pinned" => {
        const pinned = readFileLayout(db, workspaceId, file.sha256);
        if (!pinned) return missingFileParts(db, workspaceId, file);
        if (pinned.partSha256s.join() !== file.partSha256s.join())
          throw new FilePartsError("invalid", "File parts do not match the existing layout");
        renewFileLayoutInTransaction(db, workspaceId, file.sha256, nowMs);
        return "pinned";
      };
      // Pinning keeps the parts. Until then their grace must cover the next upload.
      const stillToUpload = async (missing: string[]): Promise<string[]> => {
        const kept = file.partSha256s.filter((id) => !missing.includes(id));
        await renewFileParts(db, workspaceId, kept, nowMs, storage.options.blobGraceMs);
        return missing;
      };
      const before = storage.tx(() => {
        const missing = stage();
        if (missing === "pinned") return missing;
        // A part the file repeats is uploaded and stored once.
        const lengths = new Map(file.partSha256s.map((id, i) => [id, partLength(file, i)]));
        const missingBytes = missing.reduce((bytes, id) => bytes + lengths.get(id)!, 0);
        assertContentQuota(
          storage,
          workspaceId,
          missingBytes + fileLayoutBytes(workspaceId, file) + OPERATION_ROOM_BYTES,
        );
        recordUpload(db, {
          workspaceId,
          objectId: input.objectId,
          versionId: input.versionId,
          sha256: file.sha256,
          byteLength: file.byteLength,
          storedBytes: file.partSha256s.reduce(
            (bytes, id, i) => (missing.includes(id) ? bytes : bytes + partLength(file, i)),
            0,
          ),
          updatedAtMs: nowMs,
        });
        return missing;
      });
      if (before === "pinned") return [];
      if (before.length > 0) return stillToUpload(before);
      const damaged = await damagedFileParts(db, workspaceId, file);
      if (damaged.length > 0) return stillToUpload(damaged);
      return storage.tx(() => {
        input.guard?.();
        const missing = stage();
        if (missing === "pinned") return [];
        if (missing.length === 0) {
          assertContentQuota(storage, workspaceId, fileLayoutBytes(workspaceId, file));
          pinFileLayoutInTransaction(db, workspaceId, file, nowMs);
        }
        return missing;
      });
    },
    uploads(workspaceId, nowMs) {
      if (!present) return [];
      return db
        .prepare(`SELECT object_id,version_id,sha256,byte_length,stored_bytes,updated_at_ms
          FROM sync_relay_file_uploads WHERE workspace_id=? AND updated_at_ms>?
          ORDER BY updated_at_ms DESC LIMIT ${MAX_UPLOADS}`)
        .all(workspaceId, nowMs - UPLOAD_SHOWN_MS)
        .map((row) => ({
          objectId: String(row.object_id),
          versionId: String(row.version_id),
          sha256: String(row.sha256),
          byteLength: Number(row.byte_length),
          storedBytes: Number(row.stored_bytes),
          updatedAtMs: Number(row.updated_at_ms),
        }));
    },
    parts(workspaceId, sha256) {
      if (!present) return null;
      return storage.readTx(() => readFileLayout(db, workspaceId, sha256));
    },
    part(workspaceId, sha256, ordinal) {
      if (!present) return null;
      const content = db
        .prepare(`SELECT b.content FROM sync_relay_file_layout_parts p
          JOIN sync_relay_blobs b ON b.workspace_id=p.workspace_id AND b.sha256=p.part_sha256
          WHERE p.workspace_id=? AND p.file_sha256=? AND p.ordinal=?`)
        .get(workspaceId, sha256, ordinal)?.content;
      return content instanceof Uint8Array ? content : null;
    },
    stored(workspaceId, sha256s) {
      const found = new Set<string>();
      if (!present) return found;
      const layout = db.prepare(
        "SELECT 1 FROM sync_relay_file_layouts WHERE workspace_id=? AND sha256=?",
      );
      for (const sha256 of sha256s) if (layout.get(workspaceId, sha256)) found.add(sha256);
      return found;
    },
    refuseOldReader(workspaceId) {
      if (
        present &&
        db
          .prepare("SELECT 1 FROM sync_relay_large_file_homes WHERE workspace_id=?")
          .get(workspaceId)
      )
        throw relayError(
          "api_version_too_old",
          "This home has a file over 10 MB. Update dohc on this computer to sync it.",
        );
    },
  };
}

/** The log of this home now names these files, so their uploads are over. */
export function recordNamedLargeFilesInTransaction(
  db: SqliteDb,
  workspaceId: string,
  sha256s: Iterable<string>,
): void {
  db.prepare("INSERT OR IGNORE INTO sync_relay_large_file_homes(workspace_id) VALUES(?)").run(
    workspaceId,
  );
  const end = db.prepare("DELETE FROM sync_relay_file_uploads WHERE workspace_id=? AND sha256=?");
  for (const sha256 of sha256s) end.run(workspaceId, sha256);
}

function recordUpload(db: SqliteDb, upload: LargeFileUpload & { workspaceId: string }): void {
  const { workspaceId, updatedAtMs } = upload;
  db.prepare("DELETE FROM sync_relay_file_uploads WHERE workspace_id=? AND updated_at_ms<=?").run(
    workspaceId,
    updatedAtMs - UPLOAD_SHOWN_MS,
  );
  db.prepare(`INSERT INTO sync_relay_file_uploads
    (workspace_id,object_id,version_id,sha256,byte_length,stored_bytes,updated_at_ms)
    VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(workspace_id,object_id,version_id) DO UPDATE SET sha256=excluded.sha256,
      byte_length=excluded.byte_length, stored_bytes=excluded.stored_bytes,
      updated_at_ms=excluded.updated_at_ms`).run(
    workspaceId,
    upload.objectId,
    upload.versionId,
    upload.sha256,
    upload.byteLength,
    upload.storedBytes,
    updatedAtMs,
  );
  db.prepare(`DELETE FROM sync_relay_file_uploads WHERE workspace_id=? AND (object_id,version_id) IN (
    SELECT object_id,version_id FROM sync_relay_file_uploads WHERE workspace_id=?
    ORDER BY updated_at_ms DESC, object_id, version_id LIMIT -1 OFFSET ${MAX_UPLOADS})`).run(
    workspaceId,
    workspaceId,
  );
}
