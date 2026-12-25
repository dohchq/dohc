import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { basename, isAbsolute, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
// Tests load this file directly in Node, which needs the .ts name.
import { sqliteFilePath } from "./sqlite-path.ts";

export interface WorkerOwnership {
  root: string;
  session: string;
}
export interface WorkerLease {
  close(): void;
}
export interface SupervisorOwnership extends WorkerOwnership {
  createDirectory(): Promise<string>;
  removeDirectory(directory: string): Promise<void>;
  close(): void;
}
const SESSION = ".dohc-worker-session.json",
  MANIFEST = ".dohc-worker.json",
  LOCK = ".dohc-worker-lock.sqlite";
const PENDING =
  /^\.dohc-worker\.json\.[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.tmp$/;
/**
 * The longest path SQLite opens, in bytes, with room for its "-journal" file. A lock past it could
 * be neither taken nor cleaned up, so the next start would be refused.
 */
const LONGEST_PATH = (process.platform === "win32" ? 1040 : 512) - "-journal".length;
const format = "dohc-dataset-worker-v1";
// A record or lock decides which process owns a folder, so it counts only if
// this user owns it, no other user can write it, and it has one name: the
// rule of @dohc/workspace-core's readOwnedFile, which a worker can't await.
// Windows reports no owner or mode, so there only the link count is checked.
class UntrustedOwnerFile extends Error {}
function owned(info: Stats, path: string): void {
  if (!info.isFile() || info.isSymbolicLink())
    throw new Error(`A Collection folder's owner file is not a regular file: ${path}`);
  const uid = process.getuid?.();
  if ((uid !== undefined && (info.uid !== uid || (info.mode & 0o022) !== 0)) || info.nlink > 1)
    throw new UntrustedOwnerFile(
      `A Collection folder's owner file is not one only you can change. Check it before you remove anything: ${path}`,
    );
}
function regular(path: string, optional = false): void {
  let info;
  try {
    info = lstatSync(path);
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  owned(info, path);
}
function canonical(path: string): string {
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0"))
    throw new Error("Invalid dataset worker path.");
  const info = lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new Error(`A Collection folder is not a regular folder: ${path}`);
  return realpathSync(path);
}
function child(root: string, directory: string): string {
  const dir = canonical(directory),
    name = relative(root, dir);
  if (!/^worker-[a-f0-9-]{36}$/.test(name))
    throw new Error(
      `A Collection folder is outside the folder dohc keeps Collections in: ${directory}`,
    );
  return dir;
}
function readJson(path: string): Record<string, unknown> {
  // Checked again on the open file, so a name swapped after the check changes nothing.
  regular(path);
  const fd = openSync(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  let text: string;
  try {
    const info = fstatSync(fd);
    owned(info, path);
    if (info.size > 4096) throw new Error(`A Collection folder's owner file is too large: ${path}`);
    const buffer = Buffer.alloc(4097);
    let length = 0;
    for (
      let read;
      length < buffer.length &&
      (read = readSync(fd, buffer, length, buffer.length - length, length)) > 0;
    )
      length += read;
    if (length > 4096) throw new Error(`A Collection folder's owner file is too large: ${path}`);
    text = buffer.toString("utf8", 0, length);
  } finally {
    closeSync(fd);
  }
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw Error();
    return value;
  } catch {
    throw new Error(
      `A Collection folder's owner file is damaged. Check it before you remove anything: ${path}`,
    );
  }
}
function durableJson(path: string, value: unknown): void {
  const temporary = `${path}.${randomUUID()}.tmp`,
    fd = openSync(temporary, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value), "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, path);
}
/** Saves a new file to the disk. The app keeps running while the disk works. */
async function saveNew(path: string, text: string): Promise<void> {
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(text, "utf8");
    await file.sync();
  } finally {
    await file.close();
  }
}
/** Saves a folder's list of names to the disk. As in SQLite, some mounts refuse it and Windows is left out. */
async function saveNames(path: string): Promise<void> {
  if (process.platform === "win32") return;
  const folder = await open(path, "r");
  try {
    await folder.sync();
  } catch (error) {
    if (!["EISDIR", "EINVAL", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? ""))
      throw error;
  } finally {
    await folder.close();
  }
}
/** Whether this is the unfinished record a full disk or a stopped process left: it names no owner and holds nothing. */
function emptyPending(path: string, record: string): boolean {
  if (!basename(path).startsWith(`${record}.`) || !path.endsWith(".tmp")) return false;
  const info = lstatSync(path);
  owned(info, path);
  return info.size === 0;
}
/**
 * Whether a creation that stopped before its record was named left this in a worker's folder: the
 * empty lock, or the record's pending file. No worker opens a folder without a record. On a Mac's
 * FAT disk SQLite writes one byte to an empty file it opens, and still counts it as empty.
 */
function unfinished(path: string): boolean {
  if (emptyPending(path, MANIFEST)) return true;
  const name = basename(path);
  if (name !== LOCK && !PENDING.test(name)) return false;
  const info = lstatSync(path);
  owned(info, path);
  return info.size <= (name === LOCK ? 1 : 4096);
}
function lock(path: string, create: boolean): WorkerLease {
  for (const candidate of [path, `${path}-journal`, `${path}-wal`, `${path}-shm`])
    regular(candidate, true);
  if (!create) regular(path);
  const db = new DatabaseSync(sqliteFilePath(path), { allowExtension: false });
  try {
    db.exec("PRAGMA busy_timeout=0; PRAGMA synchronous=FULL;");
    if (create)
      db.exec(
        "CREATE TABLE IF NOT EXISTS ownership(singleton INTEGER PRIMARY KEY CHECK(singleton=1));",
      );
    // A worker's lock is an empty file. Locking one would write a journal, which a full disk refuses.
    else db.exec("PRAGMA journal_mode=MEMORY;");
    db.exec("BEGIN EXCLUSIVE");
    let closed = false;
    return {
      close() {
        if (closed) return;
        closed = true;
        try {
          db.exec("ROLLBACK");
        } finally {
          db.close();
        }
      },
    };
  } catch (error) {
    db.close();
    throw new Error(
      `Another copy of dohc is using this Collection folder, or dohc cannot open it: ${path}`,
      { cause: error },
    );
  }
}
function manifest(root: string, directory: string): Record<string, unknown> {
  let value: Record<string, unknown>;
  try {
    value = readJson(join(directory, MANIFEST));
  } catch (error) {
    if (error instanceof UntrustedOwnerFile) throw error;
    throw new Error(
      `A Collection folder's owner file is missing or damaged. Check it before you remove anything: ${directory}`,
      { cause: error },
    );
  }
  if (
    value.format !== format ||
    value.root !== root ||
    value.directory !== basename(directory) ||
    typeof value.session !== "string" ||
    !/^[a-f0-9-]{36}$/.test(value.session)
  )
    throw new Error(
      `dohc does not recognize this Collection folder. Check it before you remove anything: ${directory}`,
    );
  return value;
}
function current(ownership: WorkerOwnership): void {
  const value = readJson(join(ownership.root, SESSION));
  if (
    value.format !== format ||
    value.root !== ownership.root ||
    value.session !== ownership.session
  )
    throw new Error("This Collection folder belongs to an earlier dohc session.");
}

/** Child holds this OS-backed SQLite lock until it closes. PIDs and expiry timers are not authority. */
export function acquireWorkerLease(directory: string, ownership: WorkerOwnership): WorkerLease {
  const root = canonical(ownership.root),
    dir = child(root, directory),
    expected = { root, session: ownership.session };
  const lease = lock(join(dir, LOCK), false);
  try {
    // Check after locking: a delayed child cannot open old data after startup cleanup has begun.
    current(expected);
    if (manifest(root, dir).session !== expected.session)
      throw new Error("This Collection folder belongs to another dohc session.");
    return lease;
  } catch (error) {
    lease.close();
    throw error;
  }
}

/** One supervisor owns this root. Startup removes only validated, unlocked worker directories. */
export async function acquireSupervisorOwnership(directory: string): Promise<SupervisorOwnership> {
  const root = canonical(directory),
    lease = lock(join(root, LOCK), true),
    session = randomUUID();
  let closed = false;
  const ownership = { root, session };
  function standing() {
    if (closed) throw new Error("dohc already released this Collection folder.");
    current(ownership);
  }
  async function removeDirectory(path: string): Promise<void> {
    standing();
    const dir = child(root, path);
    const names = await readdir(dir);
    // A creation that stopped before its manifest leaves a folder nothing has used.
    const unused = names.every((name) => unfinished(join(dir, name)));
    if (!unused) manifest(root, dir);
    if (!unused || names.includes(LOCK)) {
      try {
        lock(join(dir, LOCK), false).close();
      } catch (error) {
        // An older dohc made the lock last, so a creation that stopped there leaves only the
        // manifest. No child can lease a folder without its lock, so nothing uses this one.
        if (
          (error as NodeJS.ErrnoException).code !== "ENOENT" ||
          (await readdir(dir)).some((name) => name !== MANIFEST)
        )
          throw error;
      }
    }
    // Only old-session children can race startup cleanup; their session check now fails.
    const options = { recursive: true, force: true, maxRetries: 8, retryDelay: 25 };
    // The lock and record go last, so the next start can finish a removal that stopped part-way.
    const data = names.filter((name) => name !== LOCK && name !== MANIFEST);
    for (const name of [...data, LOCK, MANIFEST]) await rm(join(dir, name), options);
    await rm(dir, options);
  }
  try {
    regular(join(root, SESSION), true);
    durableJson(join(root, SESSION), { format, root, session });
    const names = await readdir(root);
    for (const name of names) {
      if (name.startsWith("worker-")) await removeDirectory(join(root, name));
      else if (name.startsWith(`${SESSION}.`) && name.endsWith(".tmp")) {
        const path = join(root, name);
        if (!emptyPending(path, SESSION)) {
          const pending = readJson(path);
          if (
            pending.format !== format ||
            pending.root !== root ||
            typeof pending.session !== "string" ||
            !/^[a-f0-9-]{36}$/.test(pending.session)
          )
            throw new Error(
              `dohc does not recognize this Collection owner file. Check it before you remove anything: ${path}`,
            );
        }
        await rm(path);
      }
    }
    return {
      ...ownership,
      async createDirectory() {
        standing();
        const path = join(root, `worker-${randomUUID()}`),
          record = join(path, MANIFEST),
          pending = `${record}.${randomUUID()}.tmp`,
          bytes = Buffer.byteLength(sqliteFilePath(join(path, LOCK)));
        if (bytes > LONGEST_PATH)
          throw new Error(
            `This Collection folder's path is too long. dohc can open ${LONGEST_PATH} bytes, and this is ${bytes}: ${path}`,
          );
        await mkdir(path);
        standing();
        // Both are on the disk before the record gets its name, so a folder with a record has its lock.
        const saves = await Promise.allSettled([
          saveNew(join(path, LOCK), ""),
          saveNew(pending, JSON.stringify({ format, root, session, directory: basename(path) })),
        ]);
        const failed = saves.find((save) => save.status === "rejected");
        if (failed) throw failed.reason;
        standing();
        await rename(pending, record);
        // Data comes next. Without this, a power cut could keep the data and lose the record's name.
        await saveNames(path);
        standing();
        return path;
      },
      removeDirectory,
      close() {
        if (closed) return;
        closed = true;
        lease.close();
      },
    };
  } catch (error) {
    closed = true;
    lease.close();
    throw error;
  }
}
