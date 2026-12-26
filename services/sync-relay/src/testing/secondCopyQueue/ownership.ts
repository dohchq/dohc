import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  realpathSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { requireProof, type Cut } from "./record";

function identity(path: string) {
  const stat = lstatSync(path, { bigint: true });
  requireProof(
    stat.isFile() && stat.nlink === 1n && !stat.isSymbolicLink() && realpathSync(path) === path,
    "storage path",
  );
  return String(stat.dev) + ":" + String(stat.ino);
}

export function existing(path: string, writable: boolean) {
  const uri = pathToFileURL(path);
  uri.searchParams.set("mode", writable ? "rw" : "ro");
  return uri.href;
}

type Handle = { name: string; close: () => void; closed: () => boolean };
export function cleanupAfter(failure: unknown, close: () => void) {
  try {
    close();
  } catch (cleanup) {
    if (failure === undefined) throw cleanup;
    throw new AggregateError([failure, cleanup], "Storage operation and cleanup failed.", {
      cause: failure,
    });
  }
}
// An uncertain close must keep the lock reachable even after the caller unwinds.
const active = new Set<Ownership>();

/** The lock has its own database. It outlives the data connections, pins,
 * pending callbacks and raw files, even on a partially completed open. */
export class Ownership {
  readonly #lock: DatabaseSync;
  readonly #identity = new Map<string, string>();
  readonly #handles: Handle[] = [];
  readonly #raw: Handle[] = [];
  readonly #staging = new Set<Handle>();
  #closed = false;
  #lost = false;
  constructor(
    path: string,
    namespace: string,
    readonly cut: Cut,
  ) {
    this.#identity.set(path, identity(path));
    const lock = (this.#lock = new DatabaseSync(existing(path, true)));
    try {
      lock.exec("PRAGMA busy_timeout=0; PRAGMA synchronous=FULL");
      requireProof(
        lock.prepare("PRAGMA journal_mode").get()?.journal_mode === "delete",
        "lock mode",
      );
      lock.exec("BEGIN EXCLUSIVE");
      const rows = lock.prepare("SELECT namespace FROM deployment LIMIT 2").all();
      requireProof(rows.length === 1 && rows[0]!.namespace === namespace, "lock identity");
      this.check();
      active.add(this);
    } catch (error) {
      lock.close();
      throw error;
    }
  }
  check() {
    requireProof(
      !this.#closed && !this.#lost && this.#lock.isOpen && this.#lock.isTransaction,
      "deployment ownership",
    );
    try {
      for (const [path, id] of this.#identity)
        requireProof(identity(path) === id, "stable storage identity");
    } catch (error) {
      this.#lost = true;
      throw error;
    }
  }
  #track(path: string) {
    this.check();
    const id = identity(path);
    if (this.#identity.has(path)) requireProof(this.#identity.get(path) === id, "tracked identity");
    else this.#identity.set(path, id);
  }
  data(name: string, path: string, writable = false) {
    this.#track(path);
    // SQLite may consult its auxiliary files during the very first read.
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      const auxiliary = path + suffix;
      const stat = lstatSync(auxiliary, { throwIfNoEntry: false });
      requireProof(
        !stat || (stat.isFile() && stat.nlink === 1 && realpathSync(auxiliary) === auxiliary),
        "WAL path",
      );
    }
    const db = new DatabaseSync(existing(path, writable), { readOnly: !writable });
    this.#handles.push({ name, close: () => db.close(), closed: () => !db.isOpen });
    this.check();
    db.exec("PRAGMA busy_timeout=0");
    requireProof(db.prepare("PRAGMA journal_mode").get()?.journal_mode === "wal", "data mode");
    if (writable) db.exec("PRAGMA synchronous=FULL");
    return db;
  }
  raw(path: string, write = false) {
    this.#track(path);
    const file = openSync(
      path,
      (write ? constants.O_RDWR : constants.O_RDONLY) | (constants.O_NOFOLLOW ?? 0),
    );
    let closed = false;
    this.#raw.push({
      name: "descriptor",
      close: () => {
        closeSync(file);
        closed = true;
      },
      closed: () => closed,
    });
    const held = fstatSync(file, { bigint: true });
    requireProof(
      held.nlink === 1n && String(held.dev) + ":" + String(held.ino) === this.#identity.get(path),
      "held storage",
    );
    return file;
  }
  flush(path: string, fd: number) {
    // Windows requires a write-capable file handle for FlushFileBuffers.
    // Open it only after proof. POSIX keeps its sole descriptor.
    fsyncSync(process.platform === "win32" ? this.raw(path, true) : fd);
  }
  stage(path: string) {
    this.check();
    const file = openSync(path, "wx+", 0o600);
    let closed = false;
    const raw = {
      name: "stage",
      close: () => {
        closeSync(file);
        closed = true;
      },
      closed: () => closed,
    };
    this.#staging.add(raw);
    return {
      file,
      verify: (inspect: (db: DatabaseSync) => void) => {
        this.check();
        const uri = pathToFileURL(path);
        // Only this completed, private backup can be opened immutable.
        uri.searchParams.set("immutable", "1");
        const copy = new DatabaseSync(uri.href, { readOnly: true });
        const handle = { name: "backup", close: () => copy.close(), closed: () => !copy.isOpen };
        this.#staging.add(handle);
        let failure: unknown;
        try {
          inspect(copy);
        } catch (error) {
          failure = error;
          throw error;
        } finally {
          cleanupAfter(failure, () => {
            this.cut("close-backup");
            handle.close();
            this.#staging.delete(handle);
          });
        }
      },
      close: () => {
        if (this.#staging.size !== 1) return; // Preserve the descriptor with a failed SQLite close.
        this.cut("close-stage");
        raw.close();
        this.#staging.delete(raw);
      },
    };
  }
  close() {
    if (this.#closed) return;
    this.#closed = true;
    let first: unknown;
    const close = (h: Handle) => {
      if (h.closed()) return;
      try {
        this.cut("close-" + h.name);
        h.close();
        requireProof(h.closed(), "closed " + h.name);
      } catch (error) {
        first ??= error;
      }
    };
    // If a writer may still be open its guard must stay pinned. Never drop
    // POSIX locks by closing the raw fd while SQLite is still using the file.
    for (const h of this.#handles.reverse()) {
      if (
        h.name === "guard" &&
        this.#handles.some((other) => other.name === "main" && !other.closed())
      )
        continue;
      close(h);
    }
    if (this.#handles.every((h) => h.closed())) for (const h of this.#raw) close(h);
    if (this.#staging.size || [...this.#handles, ...this.#raw].some((h) => !h.closed())) {
      throw first ?? new Error("Storage closure is uncertain. Keep this process isolated.");
    }
    this.cut("release");
    this.#lock.exec("ROLLBACK");
    this.#lock.close();
    active.delete(this);
    if (first) throw first;
  }
}

export function withWal<T>(path: string, writable: boolean, operation: (fd: number) => T) {
  const wal = path + "-wal";
  const id = identity(wal);
  const file = openSync(
    wal,
    (writable ? constants.O_RDWR : constants.O_RDONLY) | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const held = fstatSync(file, { bigint: true });
    requireProof(held.nlink === 1n && String(held.dev) + ":" + String(held.ino) === id, "held WAL");
    const result = operation(file);
    requireProof(identity(wal) === id, "stable WAL");
    return result;
  } finally {
    closeSync(file);
  }
}
export function flushWal(path: string) {
  const stat = lstatSync(path + "-wal", { throwIfNoEntry: false });
  if (!stat) return;
  requireProof(stat.isFile() && stat.nlink === 1, "WAL path");
  if (stat.size) withWal(path, true, fsyncSync);
}
