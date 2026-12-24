import { MAX_VERSIONED_BINARY_FILE_BYTES } from "@dohc/workspace-contracts/engine";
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
import type { SqliteDb, SyncRelayLogRow } from "./types";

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
    /** Checks the caller's access again after every wait. */
    guard?: () => void;
  }): Promise<string[]>;
  uploads(workspaceId: string, nowMs: number): LargeFileUpload[];
  parts(workspaceId: string, sha256: string): FileParts | null;
  part(workspaceId: string, sha256: string, ordinal: number): Uint8Array | null;
  /** The given digests stored here in parts. */
  stored(workspaceId: string, sha256s: Iterable<string>): Set<string>;
  /** Whether this file is stored here in parts. Then only the home's owner may read it. */
  holds(workspaceId: string, sha256: string): boolean;
  /**
   * Whether the change at `relaySeq` was outdated when it came, and it is
   * about a large file. It changed no current file.
   */
  outdated(relaySeq: number): boolean;
  /**
   * The file that the operation at `relaySeq` replaced here, when that is not
   * the one it says it starts from.
   */
  replaced(relaySeq: number): { path: string; sha256: string } | null;
  /**
   * What the operation at `relaySeq` did here. Its log row can start from a
   * file that was never current here, such as the other one a question was
   * about, and name files that a version keeps only for merging.
   */
  asApplied<
    Row extends Pick<SyncRelayLogRow, "workspaceId" | "relaySeq" | "opKind" | "payloadJson">,
  >(
    row: Row,
  ): Row;
  /**
   * The files that the `version.create` at `relaySeq` gave its version here. It
   * can name files that the version has moved on from and keeps for merging. Each
   * computer that has a large file can send it for the version, which takes it
   * once. That was decided when the operation came, and later ones don't change it.
   */
  takenSnapshots(relaySeq: number, forkSnapshots: readonly unknown[]): unknown[];
  /**
   * Whether a version begins with this large file at `path`, by the operation at
   * `relaySeq`. It doesn't if it had the file before, and moved on from it or deleted
   * it. The index of what a version began with says so too, as a later change to the
   * file is looked up there. It must have the operation already.
   */
  beginsWith(file: {
    workspaceId: string;
    versionId: string;
    objectId: string;
    path: string;
    relaySeq: number;
  }): boolean;
  /** Whether the file that a version has at `path` now was ever large. */
  isAt(workspaceId: string, versionId: string, path: string): boolean;
  /**
   * Sorts the digests an operation names as file content. `large` ones are stored
   * in parts. `refused` ones the writer can't name: it can't read parts, or the file
   * is over the ordinary limit and was sent whole, which older engines can't read.
   */
  named(
    workspaceId: string,
    sha256s: readonly string[],
    readsParts: boolean,
  ): { large: string[]; refused: string[] };
  /** Whether the log ever named a large file as this object's content. */
  wasLarge(workspaceId: string, objectId: string): boolean;
  /** Refuses a reader that can't read parts, once this home's log names a large file. */
  refuseOldReader(workspaceId: string): void;
}

const partLength = (file: FileParts, i: number): number =>
  Math.min(PART_BYTES, file.byteLength - i * PART_BYTES);

export function createLargeFiles(storage: StorageContext, accepted: boolean): LargeFiles {
  const { db } = storage;
  const present = hasLargeFileTables(db);
  // A change that had no effect does not count, but a delete always does: it
  // leaves the version without the file.
  const begins = present
    ? db.prepare(`SELECT 1 FROM sync_relay_work_reference_snapshot_objects s
        WHERE s.workspace_id=?1 AND s.version_id=?2 AND s.object_id=?3
          AND s.relay_seq=?4 AND s.path=?5
          AND NOT EXISTS (SELECT 1 FROM sync_relay_object_moments m
            WHERE m.workspace_id=?1 AND m.version_id=?2 AND m.object_id=?3
              AND (NOT EXISTS (
                  SELECT 1 FROM sync_relay_large_file_outdated_ops o WHERE o.relay_seq=m.relay_seq)
                OR EXISTS (SELECT 1 FROM sync_relay_log l WHERE l.relay_seq=m.relay_seq
                  AND json_extract(l.payload_json,'$.operation')='delete')))`)
    : null;
  const at = present
    ? db.prepare(`SELECT 1 FROM sync_relay_current_files f
        JOIN sync_relay_large_file_objects o ON o.workspace_id=f.workspace_id
        WHERE f.workspace_id=?1 AND f.version_id=?2 AND f.path=?3
          AND o.object_id IN (
            SELECT m.object_id FROM sync_relay_object_moments m
              WHERE m.workspace_id=?1 AND m.version_id=?2 AND m.relay_seq=f.state_relay_seq
            UNION ALL
            SELECT s.object_id FROM sync_relay_work_reference_snapshot_objects s
              WHERE s.workspace_id=?1 AND s.version_id=?2 AND s.path=?3
                AND s.relay_seq=f.state_relay_seq)`)
    : null;
  const tracked = present
    ? db.prepare("SELECT 1 FROM sync_relay_large_file_objects WHERE workspace_id=? AND object_id=?")
    : null;
  const leftOut = present
    ? db.prepare("SELECT ordinal FROM sync_relay_large_file_left_out_snapshots WHERE relay_seq=?")
    : null;
  return {
    accepted,
    present,
    async store(input) {
      if (!accepted) throw relayError("not_found");
      const { workspaceId, nowMs, guard = () => {} } = input;
      const file = snapshotFileParts(workspaceId, input.file);
      const pinned = (): boolean => {
        const layout = readFileLayout(db, workspaceId, file.sha256);
        if (!layout) return false;
        if (
          layout.byteLength !== file.byteLength ||
          layout.partSha256s.join() !== file.partSha256s.join()
        )
          throw new FilePartsError("invalid", "File parts do not match the existing layout");
        renewFileLayoutInTransaction(db, workspaceId, file.sha256, nowMs);
        return true;
      };
      const record = (missing: string[]) =>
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
      // Pinning keeps the parts. Until then their grace must cover the next upload.
      const stillToUpload = async (missing: string[]): Promise<string[]> => {
        const kept = file.partSha256s.filter((id) => !missing.includes(id));
        await renewFileParts(storage, workspaceId, kept, nowMs, guard);
        return missing;
      };
      const before = storage.tx(() => {
        guard();
        const missing = missingFileParts(db, workspaceId, file);
        if (pinned()) return missing;
        // A damaged part is stored and charged already, and a repeated one is stored once.
        const lengths = new Map(file.partSha256s.map((id, i) => [id, partLength(file, i)]));
        const added = storage
          .missingBlobs(workspaceId, missing)
          .reduce((bytes, id) => bytes + lengths.get(id)!, 0);
        assertContentQuota(
          storage,
          workspaceId,
          added + fileLayoutBytes(workspaceId, file) + OPERATION_ROOM_BYTES,
        );
        if (missing.length > 0) record(missing);
        return missing;
      });
      if (before.length > 0) return stillToUpload(before);
      const damaged = await damagedFileParts(db, workspaceId, file, guard);
      const after = storage.tx(() => {
        guard();
        const missing = [...new Set([...damaged, ...missingFileParts(db, workspaceId, file)])];
        if (pinned()) return missing;
        if (missing.length === 0) {
          assertContentQuota(storage, workspaceId, fileLayoutBytes(workspaceId, file));
          pinFileLayoutInTransaction(db, workspaceId, file, nowMs);
        }
        record(missing);
        return missing;
      });
      return after.length > 0 ? stillToUpload(after) : after;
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
    holds(workspaceId, sha256) {
      return this.stored(workspaceId, [sha256]).size > 0;
    },
    outdated(relaySeq) {
      return (
        present &&
        db
          .prepare("SELECT 1 FROM sync_relay_large_file_outdated_ops WHERE relay_seq=?")
          .get(relaySeq) !== undefined
      );
    },
    replaced(relaySeq) {
      const row =
        present &&
        db
          .prepare(
            "SELECT replaced_path, replaced_sha256 FROM sync_relay_large_file_replacements WHERE relay_seq=?",
          )
          .get(relaySeq);
      return row ? { path: String(row.replaced_path), sha256: String(row.replaced_sha256) } : null;
    },
    asApplied(row) {
      if (row.opKind === "version.create") {
        if (!leftOut?.get(row.relaySeq) && !row.payloadJson.includes('"forkBaseOnly"')) return row;
        const op = JSON.parse(row.payloadJson) as Record<string, unknown>;
        if (!Array.isArray(op.forkSnapshots)) return row;
        const forkSnapshots = this.takenSnapshots(row.relaySeq, op.forkSnapshots);
        if (forkSnapshots.length === op.forkSnapshots.length) return row;
        return { ...row, payloadJson: JSON.stringify({ ...op, forkSnapshots }) };
      }
      const replaced = row.opKind === "moment.append" && this.replaced(row.relaySeq);
      if (!replaced) return row;
      const op = JSON.parse(row.payloadJson) as Record<string, unknown>;
      const { path, sha256 } = replaced;
      const isDelete = op.operation === "delete";
      const payloadJson = JSON.stringify({
        ...op,
        operation: isDelete ? "delete" : op.payloadAfterPath === path ? "write" : "rename",
        payloadBeforePath: path,
        payloadBeforeBlobSha256: sha256,
        beforePath: path,
        beforeBlobSha256: sha256,
        ...(isDelete && { path, payloadAfterPath: path, payloadAfterBlobSha256: sha256 }),
      });
      return { ...row, payloadJson };
    },
    takenSnapshots(relaySeq, forkSnapshots) {
      const out = new Set(leftOut?.all(relaySeq).map((row) => Number(row.ordinal)));
      return forkSnapshots.filter(
        (file, i) =>
          !out.has(i) && (file as { forkBaseOnly?: unknown } | null)?.forkBaseOnly !== true,
      );
    },
    beginsWith({ workspaceId, versionId, objectId, path, relaySeq }) {
      return begins?.get(workspaceId, versionId, objectId, relaySeq, path) !== undefined;
    },
    isAt(workspaceId, versionId, path) {
      return at?.get(workspaceId, versionId, path) !== undefined;
    },
    named(workspaceId, sha256s, readsParts) {
      const large: string[] = [];
      const refused: string[] = [];
      if (!present) return { large, refused };
      const inParts = this.stored(workspaceId, sha256s);
      // The recorded length can be damaged, so the content's own length counts too.
      const whole = db.prepare(`SELECT 1 FROM sync_relay_blobs
        WHERE workspace_id=? AND sha256=? AND max(byte_length,length(content))>?`);
      for (const sha256 of sha256s) {
        if (inParts.has(sha256)) (readsParts ? large : refused).push(sha256);
        else if (whole.get(workspaceId, sha256, MAX_VERSIONED_BINARY_FILE_BYTES))
          refused.push(sha256);
      }
      return { large, refused };
    },
    wasLarge(workspaceId, objectId) {
      return tracked?.get(workspaceId, objectId) !== undefined;
    },
    refuseOldReader(workspaceId) {
      if (
        present &&
        db
          .prepare("SELECT 1 FROM sync_relay_large_file_objects WHERE workspace_id=? LIMIT 1")
          .get(workspaceId)
      )
        throw relayError(
          "api_version_too_old",
          "This home has a file over 10 MB. Update dohc on this computer to sync it.",
        );
    },
  };
}

/** The log of this home now names these large files, by digest, for these objects. */
export function recordNamedLargeFilesInTransaction(
  db: SqliteDb,
  workspaceId: string,
  named: Iterable<readonly [sha256: string, objectIds: Iterable<string>]>,
): void {
  const mark = db.prepare(
    "INSERT OR IGNORE INTO sync_relay_large_file_objects(workspace_id,object_id) VALUES(?,?)",
  );
  const end = db.prepare("DELETE FROM sync_relay_file_uploads WHERE workspace_id=? AND sha256=?");
  for (const [sha256, objectIds] of named) {
    end.run(workspaceId, sha256);
    for (const objectId of objectIds) mark.run(workspaceId, objectId);
  }
}

/** What an operation did about files that were ever large, when that is not what it says. */
export type LargeFileChange =
  | "outdated"
  /** The file it replaced. */
  | { path: string; sha256: string }
  /** Which of its `forkSnapshots` the version did not take. */
  | { leftOut: number[] };

/** Keeps what `asApplied`, `takenSnapshots` or `outdated` answers. */
export function recordLargeFileChangeInTransaction(
  db: SqliteDb,
  relaySeq: number,
  did: LargeFileChange,
): void {
  if (did === "outdated")
    db.prepare("INSERT INTO sync_relay_large_file_outdated_ops(relay_seq) VALUES(?)").run(relaySeq);
  else if ("leftOut" in did) {
    const leaveOut = db.prepare(
      "INSERT INTO sync_relay_large_file_left_out_snapshots(relay_seq,ordinal) VALUES(?,?)",
    );
    for (const ordinal of did.leftOut) leaveOut.run(relaySeq, ordinal);
  } else
    db.prepare("INSERT INTO sync_relay_large_file_replacements VALUES(?,?,?)").run(
      relaySeq,
      did.path,
      did.sha256,
    );
}

/**
 * Keeps what `outdated` answers, once the current files have taken in this
 * `moment.append`. Later operations can change them, so it can't be asked then.
 */
export function recordOutdatedLargeFileOpInTransaction(
  { db, largeFiles }: Pick<StorageContext, "db" | "largeFiles">,
  workspaceId: string,
  payloadJson: string,
  relaySeq: number,
): void {
  if (!largeFiles.present) return;
  const op = JSON.parse(payloadJson) as Record<string, unknown>;
  const isLarge = (sha256: unknown) =>
    typeof sha256 === "string" && largeFiles.holds(workspaceId, sha256);
  const current = db.prepare(`SELECT blob_sha256 FROM sync_relay_current_files
    WHERE workspace_id=? AND version_id=? AND path=? AND state_relay_seq<>?`);
  const stayed = (path: unknown) =>
    typeof path === "string" && typeof op.versionId === "string"
      ? current.get(workspaceId, op.versionId, path, relaySeq)?.blob_sha256
      : undefined;
  const { payloadBeforePath: from, payloadAfterPath: to } = op;
  const involved = [
    op.payloadBeforeBlobSha256,
    op.payloadAfterBlobSha256,
    stayed(from),
    stayed(to),
  ].some(isLarge);
  // One that took effect left nothing where it deleted, moved from or wrote.
  if (involved && [from, to].some((path) => stayed(path) !== undefined))
    db.prepare("INSERT INTO sync_relay_large_file_outdated_ops(relay_seq) VALUES(?)").run(relaySeq);
}

/** Not charged to the account: at most 1,000 short rows, gone within a day. */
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
