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
import { mkdir, readdir, rm } from "node:fs/promises";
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
/** Whether this is the unfinished record a full disk or a stopped process left: it names no owner and holds nothing. */
function emptyPending(path: string, record: string): boolean {
  if (!basename(path).startsWith(`${record}.`) || !path.endsWith(".tmp")) return false;
  const info = lstatSync(path);
  owned(info, path);
  return info.size === 0;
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
    // A creation that stopped before its manifest leaves a folder nothing has used.
    if (!(await readdir(dir)).every((name) => emptyPending(join(dir, name), MANIFEST))) {
      manifest(root, dir);
      try {
        lock(join(dir, LOCK), false).close();
      } catch (error) {
        // A creation that stopped before the lock leaves only the manifest. No
        // child can lease a folder without its lock, so nothing uses this one.
        if (
          (error as NodeJS.ErrnoException).code !== "ENOENT" ||
          (await readdir(dir)).some((name) => name !== MANIFEST)
        )
          throw error;
      }
    }
    // Only old-session children can race startup cleanup; their session check now fails.
    await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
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
        const path = join(root, `worker-${randomUUID()}`);
        await mkdir(path);
        standing();
        durableJson(join(path, MANIFEST), { format, root, session, directory: basename(path) });
        const worker = lock(join(path, LOCK), true);
        worker.close();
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
