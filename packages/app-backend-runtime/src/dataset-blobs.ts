import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, openSync, read, unlinkSync } from "node:fs";
import { promisify } from "node:util";
import { mkdir, open, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  APP_BACKEND_OPERATION_FILES,
  AppBackendLimitError,
  appBackendFileSignatureMatches,
  appBackendLimit,
  type AppBackendFile,
} from "@dohc/security-contract/app-backend";
import type { DatasetAuthority } from "./dataset-host.js";

const CHUNK = 1024 * 1024;
const readAsync = promisify(read);
const SHA = /^[a-f0-9]{64}$/;

export interface DatasetBlobStoreOptions {
  /** Holds `<sha256(workspaceId)>/<sha256[0..2]>/<sha256>` and `tmp`. */
  root: string;
  /** Whether a committed row in this workspace names these bytes. Runs in the same tick as the unlink. */
  referenced(workspaceId: string, sha256: string): boolean;
  /** Every workspace with a row naming bytes. Read only by the exclusive startup sweep. */
  workspaces(): Iterable<string>;
  /** True while a transaction is open, when uncommitted deletes must not unlink bytes. */
  busy(): boolean;
}
export interface DatasetBlob {
  sha256: string;
  byteLength: number;
  /** Call once the row naming these bytes committed or failed. Unlinks them unless a row names them. */
  release(): void;
}
export interface DatasetBlobRef {
  sha256: string;
  byteLength: number;
}

/**
 * Content-addressed Collection file bytes on disk, per workspace. Bytes reach
 * their final name, synced, before any row names them, and leave only after no
 * committed row does, so a committed row never names missing bytes.
 */
export function createDatasetBlobStore(options: DatasetBlobStoreOptions) {
  const pins = new Map<string, number>();
  // One publish per bytes at a time, so a second writer sees them only once they are synced.
  const publishing = new Map<string, Promise<void>>();
  const tmp = join(options.root, "tmp");
  const scopeDir = (workspaceId: string) => createHash("sha256").update(workspaceId).digest("hex");
  const path = (dir: string, sha: string) => {
    if (!SHA.test(sha)) throw new Error("Invalid Collection file.");
    return join(options.root, dir, sha.slice(0, 2), sha);
  };
  const pin = (key: string, by: number) => {
    const count = (pins.get(key) ?? 0) + by;
    if (count > 0) pins.set(key, count);
    else pins.delete(key);
  };
  /** Unlinks unless pinned, mid-transaction or named by a row, all checked in this tick. */
  function drop(dir: string, sha: string, workspaceId: string | undefined) {
    if (pins.has(`${dir}/${sha}`) || options.busy()) return;
    if (workspaceId !== undefined && options.referenced(workspaceId, sha)) return;
    try {
      unlinkSync(path(dir, sha));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        console.warn("dataset_blob_unlink_deferred", (error as Error).message);
    }
  }
  async function write(
    workspaceId: string,
    source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
    limits: { maxBytes: number; contentType?: string; expected?: DatasetBlobRef },
  ): Promise<DatasetBlob> {
    await mkdir(tmp, { recursive: true, mode: 0o700 });
    const part = join(tmp, `${randomUUID()}.part`);
    const handle = await open(part, "wx", 0o600);
    const hash = createHash("sha256");
    let size = 0,
      head = Buffer.alloc(0);
    const signature = () => {
      if (limits.contentType && !appBackendFileSignatureMatches(limits.contentType, head))
        throw new Error("File content does not match its type.");
    };
    try {
      for await (const chunk of source) {
        if (!(chunk instanceof Uint8Array))
          throw new Error("Collection file stream sent an invalid chunk.");
        size += chunk.byteLength;
        if (size > limits.maxBytes || (limits.expected && size > limits.expected.byteLength))
          throw new Error("Collection file stream exceeds its declared length.");
        if (head.byteLength < 16) {
          head = Buffer.concat([head, chunk.subarray(0, 16 - head.byteLength)]);
          if (head.byteLength === 16) signature();
        }
        hash.update(chunk);
        for (let written = 0; written < chunk.byteLength;)
          written += (await handle.write(chunk, written)).bytesWritten;
      }
      if (head.byteLength < 16) signature();
      await handle.sync();
    } catch (error) {
      await handle.close();
      await rm(part, { force: true });
      throw error;
    }
    await handle.close();
    const sha256 = hash.digest("hex");
    if (
      size < 1 ||
      (limits.expected &&
        (size !== limits.expected.byteLength || sha256 !== limits.expected.sha256))
    ) {
      await rm(part, { force: true });
      throw new Error("Collection file integrity check failed.");
    }
    const dir = scopeDir(workspaceId),
      key = `${dir}/${sha256}`,
      final = path(dir, sha256);
    pin(key, 1);
    const previous = publishing.get(key);
    const publish = (async () => {
      await previous;
      const created = await mkdir(dirname(final), { recursive: true, mode: 0o700 });
      const exists = await stat(final).then(
        () => true,
        () => false,
      );
      if (exists) await rm(part, { force: true });
      else await rename(part, final);
      // Bytes already there sync again: the writer that renamed them may have failed before its sync.
      await syncDirectory(dirname(final));
      if (created || exists) {
        await syncDirectory(join(options.root, dir));
        await syncDirectory(options.root);
        // The first upload also created the root, inside the folder that holds the store.
        await syncDirectory(dirname(options.root));
      }
    })();
    const settled = publish.catch(() => {});
    publishing.set(key, settled);
    try {
      await publish;
    } catch (error) {
      pin(key, -1);
      await rm(part, { force: true });
      throw error;
    } finally {
      if (publishing.get(key) === settled) publishing.delete(key);
    }
    let released = false;
    return {
      sha256,
      byteLength: size,
      release() {
        if (released) return;
        released = true;
        pin(key, -1);
        drop(dir, sha256, workspaceId);
      },
    };
  }
  async function stored(dir: string): Promise<string[]> {
    const found: string[] = [];
    for (const prefix of await list(join(options.root, dir)))
      for (const sha of await list(join(options.root, dir, prefix)))
        if (SHA.test(sha) && sha.startsWith(prefix)) found.push(sha);
    return found;
  }
  return {
    write,
    /** Removes this workspace's bytes no committed row names. */
    async collect(workspaceId: string): Promise<void> {
      const dir = scopeDir(workspaceId);
      for (const sha of await stored(dir)) drop(dir, sha, workspaceId);
    },
    /** After a commit that removed rows: unlinks these bytes unless a row still names them. */
    unlinkUnreferenced(workspaceId: string, sha256s: Iterable<string>) {
      for (const sha of sha256s) drop(scopeDir(workspaceId), sha, workspaceId);
    },
    /** Exclusive startup only: no write is under way, so every temp file is crash residue. */
    async sweep() {
      await rm(tmp, { recursive: true, force: true });
      const owners = new Map<string, string>();
      for (const id of options.workspaces()) owners.set(scopeDir(id), id);
      for (const dir of await list(options.root))
        if (dir !== "tmp") for (const sha of await stored(dir)) drop(dir, sha, owners.get(dir));
    },
    /**
     * 1 MiB chunks, checked against their row as they stream. Opens the file
     * now, so a caller inside a transaction holds these bytes, and keeps the
     * last chunk back until the length and hash match. Call `return()` if
     * the chunks are not read to the end.
     */
    open(workspaceId: string, file: DatasetBlobRef): AsyncIterableIterator<Uint8Array> {
      let fd: number | undefined;
      try {
        fd = openSync(path(scopeDir(workspaceId), file.sha256), "r");
      } catch {
        throw new Error("This Collection file is unavailable.");
      }
      const hash = createHash("sha256");
      let offset = 0,
        reading = false,
        ended = false;
      // A read in flight still uses the descriptor, so it closes once that read ends.
      const close = () => {
        ended = true;
        if (reading || fd === undefined) return;
        closeSync(fd);
        fd = undefined;
      };
      const failed = () => new Error("Collection file integrity check failed.");
      const readAt = async (buffer: Buffer, at: number) => {
        let got = 0;
        while (got < buffer.byteLength) {
          const { bytesRead } = await readAsync(
            fd!,
            buffer,
            got,
            buffer.byteLength - got,
            at + got,
          );
          if (!bytesRead) break;
          got += bytesRead;
        }
        return got;
      };
      const iterator: AsyncIterableIterator<Uint8Array> = {
        [Symbol.asyncIterator]: () => iterator,
        async next() {
          if (ended) return { done: true, value: undefined };
          reading = true;
          try {
            const chunk = Buffer.allocUnsafe(Math.min(CHUNK, file.byteLength - offset));
            if ((await readAt(chunk, offset)) !== chunk.byteLength) throw failed();
            hash.update(chunk);
            offset += chunk.byteLength;
            if (offset === file.byteLength) {
              ended = true;
              const extra = await readAt(Buffer.alloc(1), offset);
              if (extra || hash.digest("hex") !== file.sha256) throw failed();
            }
            return { done: false, value: chunk };
          } catch (error) {
            ended = true;
            throw error;
          } finally {
            reading = false;
            if (ended) close();
          }
        },
        async return() {
          close();
          return { done: true, value: undefined };
        },
      };
      return iterator;
    },
  };
}
export type DatasetBlobStore = ReturnType<typeof createDatasetBlobStore>;

/**
 * Moves bytes an older build kept in `table.content` to the store, then drops
 * the column. A crash before the drop leaves the rows as they were, and the
 * next start moves them again.
 */
export async function moveInlineDatasetFiles(
  db: {
    readonly isTransaction?: boolean;
    exec(sql: string): void;
    prepare(sql: string): {
      all(...params: unknown[]): Array<Record<string, unknown>>;
      get(...params: unknown[]): Record<string, unknown> | undefined;
    };
  },
  table: string,
  blobs: DatasetBlobStore,
  transaction: (work: () => void) => void,
  localWorkspaceId?: string,
): Promise<void> {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some((column) => column.name === "content")) return;
  const changed = () =>
    new Error("Collection storage changed while moving files. Reopen it to try again.");
  // data_version sees other connections. Our own row and schema changes need separate checks.
  const version = () => {
    const values = [
      db.prepare("PRAGMA main.data_version").get()?.data_version,
      db.prepare("SELECT total_changes() AS count").get()?.count,
      db.prepare("PRAGMA main.schema_version").get()?.schema_version,
    ];
    if (!values.every(Number.isSafeInteger)) throw changed();
    return values.join("/");
  };
  if (db.isTransaction) throw changed();
  const before = version();
  const rows = db.prepare(`SELECT rowid AS id FROM ${table}`).all();
  const source = db.prepare(`SELECT workspace_id,metadata,content FROM ${table} WHERE rowid=?`);
  // Check this row with the collector's predicate. JSON.parse and SQLite can disagree on duplicate keys.
  const reference = db.prepare(
    `SELECT 1 FROM ${table} WHERE rowid=? AND workspace_id=? AND json_extract(metadata,'$.sha256')=?`,
  );
  for (const { id } of rows) {
    const row = source.get(id);
    if (!row) throw changed();
    const { workspace_id: workspaceId, metadata, content } = row;
    const file =
      typeof metadata === "string" ? (JSON.parse(metadata) as DatasetBlobRef | null) : null;
    if (
      typeof workspaceId !== "string" ||
      !workspaceId ||
      (localWorkspaceId !== undefined && workspaceId !== localWorkspaceId) ||
      !(content instanceof Uint8Array) ||
      !file ||
      typeof file.sha256 !== "string" ||
      !SHA.test(file.sha256) ||
      file.byteLength !== content.byteLength ||
      file.byteLength === 0 ||
      !reference.get(id, workspaceId, file.sha256)
    )
      throw new Error("A Collection file does not match its record, so it was not moved.");
    const blob = await blobs.write(workspaceId, [content], {
      maxBytes: file.byteLength,
      expected: file,
    });
    blob.release();
    // Release can unlink an unreferenced file. A pre-existing file can also have the right name but wrong bytes.
    for await (const _ of blobs.open(workspaceId, blob));
  }
  if (db.isTransaction) throw changed();
  transaction(() => {
    // Both hosts hold BEGIN IMMEDIATE here. No writer can get between this check and the drop.
    if (db.isTransaction === false || version() !== before) throw changed();
    db.exec(`ALTER TABLE ${table} DROP COLUMN content`);
  });
}

/** Where a store under `root` keeps these bytes, for backups that copy them. */
export function datasetBlobPath(root: string, workspaceId: string, sha256: string): string {
  if (!SHA.test(sha256)) throw new Error("Invalid Collection file.");
  const dir = createHash("sha256").update(workspaceId).digest("hex");
  return join(root, dir, sha256.slice(0, 2), sha256);
}

/** The most expired uploads one sweep deletes, so a sweep stays short inside a transaction. */
export const STAGED_FILE_SWEEP = 128;
/** A Collection file's id. Any string of this shape in a write's input may name one. */
export const DATASET_FILE_ID = /^[A-Za-z0-9_-]{16,128}$/;

/** Only the Owner with no App, directly or through their agent, attaches files others uploaded. */
export function attachesOthersFiles(authority: Pick<DatasetAuthority, "caller" | "appId">) {
  return authority.caller.kind === "owner" && authority.appId === undefined;
}

/**
 * One participant's view of a Collection's files, in the host's own table. The
 * host builds it for each participant and calls it in its transaction.
 */
export interface StagedDatasetFiles {
  /** The Collection's file under this id, whoever uploaded it. `own`: this participant did. */
  get(
    fileId: string,
  ): { file: AppBackendFile; own: boolean; attached: boolean; expiresAtMs: number } | undefined;
  /** Marks the file attached at `revision` unless it already is. False when it expired first. */
  attach(fileId: string, revision: number, now: number): boolean;
  /** Deletes up to `limit` expired unsubmitted uploads, this participant's first, frees their space, and returns their hashes. */
  removeExpired(now: number, limit: number): string[];
  /** The participant's upload under this retry key, attached or not. */
  find(retryKey: string): AppBackendFile | undefined;
  /** The participant's unsubmitted uploads that have not expired. */
  pending(now: number): { count: number; bytes: number };
  /** Inserts the participant's upload and charges its space. */
  insert(file: AppBackendFile, retryKey: string, now: number, expiresAtMs: number): void;
}
export interface StagingLimits {
  /** A host check that runs before the participant's caps, such as a workspace quota. */
  quota?(byteLength: number): void;
  /** The most bytes one participant's unsubmitted uploads may hold. */
  pendingBytes?: number;
  /** The host's own error for each refusal. */
  refuse(reason: "retryKeyReused" | "tooManyPending"): Error;
}

/**
 * The participant's upload under `retryKey`, if there is one. Otherwise refuses
 * `byteLength` more bytes past the quota or the participant's unsubmitted uploads.
 */
export function admitStagedFile(
  files: StagedDatasetFiles,
  retryKey: string,
  byteLength: number,
  now: number,
  limits: StagingLimits,
): AppBackendFile | undefined {
  const existing = files.find(retryKey);
  if (existing) return existing;
  limits.quota?.(byteLength);
  const pending = files.pending(now);
  if (pending.count >= APP_BACKEND_OPERATION_FILES) throw limits.refuse("tooManyPending");
  const used = pending.bytes + byteLength;
  if (limits.pendingBytes !== undefined && used > limits.pendingBytes)
    throw new AppBackendLimitError(
      appBackendLimit("Unsubmitted uploads", limits.pendingBytes, used, "bytes"),
    );
  return undefined;
}

/**
 * Stages bytes already in the blob store as the participant's upload for a day,
 * or replays the upload `retryKey` names. Call in the host's transaction, and
 * unlink `removed` once it ends.
 */
export function stageDatasetFile(
  files: StagedDatasetFiles,
  upload: Omit<AppBackendFile, "fileId"> & { retryKey: string },
  now: number,
  limits: StagingLimits,
): { file: AppBackendFile; replayed: boolean; removed: string[] } {
  const removed = files.removeExpired(now, STAGED_FILE_SWEEP);
  const { retryKey, name, contentType, byteLength, sha256 } = upload;
  const existing = admitStagedFile(files, retryKey, byteLength, now, limits);
  if (existing) {
    if (
      existing.sha256 !== sha256 ||
      existing.name !== name ||
      existing.contentType !== contentType
    )
      throw limits.refuse("retryKeyReused");
    return { file: existing, replayed: true, removed };
  }
  const fileId = randomBytes(24).toString("base64url");
  const file: AppBackendFile = { fileId, name, contentType, byteLength, sha256 };
  files.insert(file, retryKey, now, now + 86_400_000);
  return { file, replayed: false, removed };
}

/**
 * The Collection files a write's input names that its caller may attach, and
 * the commit step that attaches them. Call it before the write runs, and call
 * `attach` inside the host's commit transaction.
 */
export function operationFiles(
  files: Pick<StagedDatasetFiles, "get" | "attach">,
  authority: Pick<DatasetAuthority, "caller" | "appId">,
  input: unknown,
  now: () => number,
  refuse: (reason: "tooMany" | "unavailable" | "expired", message: string) => Error,
): { files: AppBackendFile[]; attach(revision: number, fileIds: readonly string[]): void } {
  const ids = new Set<string>();
  const collect = (value: unknown): void => {
    if (typeof value === "string" && DATASET_FILE_ID.test(value)) ids.add(value);
    else if (Array.isArray(value)) value.forEach(collect);
    else if (value && typeof value === "object") Object.values(value).forEach(collect);
  };
  collect(input);
  const reachable = (fileId: string) => {
    const found = files.get(fileId);
    return found && (found.own || attachesOthersFiles(authority)) ? found : undefined;
  };
  const captured = [...ids].flatMap((fileId) => {
    const found = reachable(fileId);
    return found && (found.attached || found.expiresAtMs > now()) ? [found.file] : [];
  });
  if (captured.length > APP_BACKEND_OPERATION_FILES)
    throw refuse("tooMany", `An action can attach at most ${APP_BACKEND_OPERATION_FILES} files.`);
  const capturedIds = new Set(captured.map((file) => file.fileId));
  return {
    files: captured,
    attach(revision, fileIds) {
      for (const fileId of fileIds) {
        // Only ids captured above reach the host, so each has the file id's shape.
        if (!capturedIds.has(fileId) || !reachable(fileId))
          throw refuse("unavailable", "This Collection file is unavailable.");
        if (!files.attach(fileId, revision, now()))
          throw refuse("expired", "This Collection file expired. Upload it again.");
      }
    },
  };
}

async function list(dir: string): Promise<string[]> {
  return readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
    throw error;
  });
}
async function syncDirectory(dir: string): Promise<void> {
  // Windows cannot open directory handles for fsync through Node; NTFS journals the rename.
  if (process.platform === "win32") return;
  const handle = await open(dir, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
