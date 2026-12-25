import { randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SecondCopyBucket } from "./secondCopyBucket";
import { applyRelayCommit, RelayCommitReader, type RelayCommit } from "./secondCopyCommits";
import {
  assertFollows,
  logName,
  logPrefix,
  objectHash,
  openLogObject,
  openObject,
  sealLogObject,
  type LogObject,
} from "./secondCopyFormat";
import { SecondCopyLog, type LogEnd, type RelayFullCopy, type RelayState } from "./secondCopyLog";
import { RelayHistoryChangedError } from "./storage/writeOwner";
import type { SqliteDb } from "./storage/types";

const KEY = randomBytes(32);
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
function folder(): string {
  const root = mkdtempSync(join(tmpdir(), "relay-copy-log-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** A bucket in memory. `before` can fail or hold a write, and `after` can lose its answer. */
function memoryBucket() {
  const objects = new Map<string, Buffer>(),
    sent: { name: string; body: Buffer }[] = [],
    signals: (AbortSignal | undefined)[] = [];
  const faults: { before?: (name: string) => unknown; after?: (name: string) => unknown } = {};
  const bucket: SecondCopyBucket = {
    async put(name, body, signal) {
      sent.push({ name, body });
      signals.push(signal);
      await faults.before?.(name);
      const taken = objects.has(name);
      if (!taken) objects.set(name, Buffer.from(body));
      await faults.after?.(name);
      return taken ? "exists" : "created";
    },
    get: async (name) => objects.get(name) ?? null,
    list: async (prefix, after = "") =>
      [...objects.keys()].filter((name) => name.startsWith(prefix) && name > after).sort(),
  };
  return { bucket, objects, sent, signals, faults };
}
type Memory = ReturnType<typeof memoryBucket>;

const state = (stamp: number, nonce = `nonce-${stamp}`): RelayState => ({ stamp, nonce });
const commit = (fill: number, pages = 1): RelayCommit => ({
  pages: new Map(Array.from({ length: pages }, (_, at) => [at + 1, Buffer.alloc(512, fill)])),
  databasePages: 9,
});
type Options = ConstructorParameters<typeof SecondCopyLog>[0];
function openLog(memory: Memory, options: Partial<Options> = {}) {
  const log = new SecondCopyLog({
    bucket: memory.bucket,
    key: KEY,
    namespace: "relay",
    generation: 1,
    writer: "this-start",
    writers: new Set(["earlier-start", "this-start"]),
    end: null,
    fullCopy: async () => fullCopy(state(5)),
    ...options,
    limits: { retryAfterMs: 1, ...options.limits },
  });
  cleanups.push(() => log.close());
  return log;
}
function fullCopy(at: RelayState, content = "the whole database"): RelayFullCopy {
  const path = join(folder(), "full");
  writeFileSync(path, content);
  return { ...at, path, remove: () => rmSync(path) };
}
/** Reads the log from its start, and checks every link. */
async function readLog(memory: Memory, namespace = "relay") {
  const objects: LogObject[] = [];
  let end: LogEnd | null = null;
  for (const name of await memory.bucket.list(logPrefix(1))) {
    const sealed = memory.objects.get(name)!;
    expect(name).toBe(logName(1, objects.length + 1));
    const object = await openLogObject(KEY, 1, objects.length + 1, sealed);
    assertFollows(namespace, end, object);
    end = { place: object, hash: objectHash(sealed) };
    objects.push(object);
  }
  return { objects, end };
}
const shape = (objects: LogObject[]) =>
  objects.map((object) => [
    object.kind === "full" ? "full" : object.commits.map(({ pages }) => pages.get(1)![0]),
    object.stamp,
  ]);
/** Holds writes of log objects until `release` is called. */
function holdWrites(memory: Memory) {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  memory.faults.before = () => held;
  return () => {
    memory.faults.before = undefined;
    release();
  };
}
const onItsWay = (memory: Memory, index: number) =>
  vi.waitFor(() => expect(memory.sent.at(-1)!.name).toBe(logName(1, index)));

describe("sending the log", () => {
  it("rebuilds the relay's database from what it stored, through failures and a new start", async () => {
    const root = folder(),
      path = join(root, "relay.sqlite"),
      memory = memoryBucket(),
      namespace = randomUUID();
    const db = new DatabaseSync(path),
      reader = new RelayCommitReader(path);
    cleanups.push(() => {
      reader.close();
      if (db.isOpen) db.close();
    });
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE notes (id INTEGER PRIMARY KEY, body)");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    reader.hold(db as unknown as SqliteDb);
    let count = 0;
    // The relay keeps its state in the database. Here the number of commits is enough.
    const copyDatabase = async (): Promise<RelayFullCopy> => {
      const at = state(count),
        file = join(root, `full-${randomUUID()}`);
      await backup(db, file, { rate: -1 });
      return { ...at, path: file, remove: () => rmSync(file) };
    };
    // Every third write fails before it is stored, and every fourth loses its answer.
    let writes = 0;
    memory.faults.before = () => {
      if (++writes % 3 === 0) throw new Error("not stored");
    };
    memory.faults.after = () => {
      if (writes % 4 === 0) throw new Error("answer lost");
    };
    const options = { namespace, fullCopy: copyDatabase, limits: { partBytes: 5_000 } };
    let log = openLog(memory, options);
    log.addFullCopy(state(0));
    await log.saved();
    const write = (sql: string) => {
      db.exec(sql);
      count += 1;
      log.add([reader.next()!], state(count));
      expect(reader.next()).toBeNull();
    };
    for (let round = 0; round < 12; round += 1) {
      write(`INSERT INTO notes (body) VALUES (randomblob(${round * 1_500}))`);
      if (round % 5 === 0) await log.saved();
    }
    await log.saved();
    log.close();

    const { end } = await readLog(memory, namespace);
    log = openLog(memory, { ...options, end, writer: "next-start" });
    write("DELETE FROM notes WHERE id % 2 = 0");
    write("VACUUM");
    await log.saved();
    reader.close();
    db.close();

    const { objects } = await readLog(memory, namespace);
    expect(objects.at(-1)).toMatchObject({ stamp: 14, writer: "next-start" });
    const rebuilt = join(root, "rebuilt.sqlite"),
      file = openSync(rebuilt, "w+");
    for (const object of objects) {
      if (object.kind === "commits")
        for (const each of object.commits) applyRelayCommit(file, each);
      else {
        expect(object.parts.length).toBeGreaterThan(1);
        for (const { name, sha256 } of object.parts) {
          const sealed = memory.objects.get(name)!;
          expect(objectHash(sealed)).toBe(sha256);
          writeSync(file, await openObject(KEY, name, sealed));
        }
      }
    }
    closeSync(file);
    expect(readFileSync(rebuilt).equals(readFileSync(path))).toBe(true);
  });

  it("sends one object at a time, and everything that waits in the next one", async () => {
    const memory = memoryBucket(),
      copies = [state(5), state(9)];
    const log = openLog(memory, { fullCopy: async () => fullCopy(copies.shift()!) });
    log.addFullCopy(state(5));
    await log.saved();
    const release = holdWrites(memory);
    log.add([commit(6)], state(6));
    await onItsWay(memory, 2);
    for (const stamp of [7, 8]) log.add([commit(stamp)], state(stamp));
    log.add([], state(8));
    log.addFullCopy(state(8));
    log.add([commit(9)], state(9));
    expect(memory.sent.filter(({ name }) => name.startsWith("log/")).length).toBe(2);
    release();
    await log.saved();
    expect(shape((await readLog(memory)).objects)).toEqual([
      ["full", 5],
      [[6], 6],
      [[7, 8], 8],
      ["full", 9],
    ]);
  });

  it("limits how much goes into one object, and never splits what was added together", async () => {
    const memory = memoryBucket(),
      log = openLog(memory, { limits: { batchBytes: 1_024 } });
    log.addFullCopy(state(5));
    log.add([commit(6), commit(7), commit(8)], state(8));
    for (const stamp of [9, 10, 11]) log.add([commit(stamp)], state(stamp));
    await log.saved();
    expect(shape((await readLog(memory)).objects)).toEqual([
      ["full", 5],
      [[6, 7, 8], 8],
      [[9, 10], 10],
      [[11], 11],
    ]);
  });

  it("sends a full copy instead of commits that are too large, and leaves out what it holds", async () => {
    const memory = memoryBucket();
    let copies = 0;
    const log = openLog(memory, {
      fullCopy: async () => {
        if (copies++ === 0) return fullCopy(state(5));
        // The relay goes on. This copy already holds commit 8, though it's too large too. Commit 9 comes after it.
        log.add([commit(8, 3)], state(8));
        log.add([commit(9)], state(9));
        return fullCopy(state(8));
      },
      limits: { batchBytes: 1_024, commitsBytes: 1_024 },
    });
    log.addFullCopy(state(5));
    await log.saved();
    const release = holdWrites(memory);
    log.add([commit(6)], state(6));
    await onItsWay(memory, 2);
    log.add([commit(7, 3)], state(7));
    release();
    await vi.waitFor(() => expect(copies).toBe(2));
    await log.saved();
    expect(shape((await readLog(memory)).objects)).toEqual([
      ["full", 5],
      [[6], 6],
      ["full", 8],
      [[9], 9],
    ]);
  });

  it("makes another full copy when it is asked for one while it makes one", async () => {
    const memory = memoryBucket();
    let copies = 0;
    const log = openLog(memory, {
      fullCopy: async () => {
        if (copies++ === 0) log.addFullCopy(state(5));
        return fullCopy(state(5));
      },
    });
    log.addFullCopy(state(5));
    await log.saved();
    expect(copies).toBe(2);
    expect((await readLog(memory)).objects.length).toBe(2);
  });

  it("stops when a full copy holds a state that was never added", async () => {
    for (const at of [state(4), state(6, "other"), state(7), state(9)]) {
      const memory = memoryBucket(),
        log = openLog(memory, { fullCopy: async () => fullCopy(at) });
      log.addFullCopy(state(5));
      log.add([commit(6)], state(6));
      // The log has no place between commits that were added together.
      log.add([commit(7), commit(8)], state(8));
      await expect(log.saved()).rejects.toThrow("doesn't match any state");
      expect(await memory.bucket.list("log/")).toEqual([]);
    }
  });

  it("stops when a full copy misses what was added before it was made", async () => {
    const memory = memoryBucket(),
      copies = [state(5), state(6)],
      log = openLog(memory, { fullCopy: async () => fullCopy(copies.shift()!) });
    log.addFullCopy(state(5));
    await log.saved();
    const release = holdWrites(memory);
    log.add([commit(6)], state(6));
    await onItsWay(memory, 2);
    log.addFullCopy(state(6));
    log.add([commit(7)], state(7));
    release();
    await expect(log.saved()).rejects.toThrow("older than the relay");
    expect((await readLog(memory)).end!.place.stamp).toBe(6);
  });

  it("refuses commits that leave a gap, and a log without a full copy at its start", async () => {
    const log = openLog(memoryBucket());
    expect(() => log.add([commit(1)], state(1))).toThrow("needs a full copy");
    log.addFullCopy(state(5));
    expect(() => log.add([commit(7)], state(7))).toThrow("needs a full copy");
    expect(() => log.add([], state(6))).toThrow("needs a full copy");
    expect(() => log.add([], state(5, "other"))).toThrow("needs a full copy");
    log.add([commit(6)], state(6));
    for (const other of [state(5), state(6, "other")])
      expect(() => log.addFullCopy(other)).toThrow("doesn't hold what was already added");
    await log.saved();
  });

  it("waits for what was added, also when the commit number stays the same", async () => {
    const memory = memoryBucket(),
      log = openLog(memory);
    await log.saved();
    log.addFullCopy(state(5));
    await log.saved();
    const release = holdWrites(memory);
    log.addFullCopy(state(5));
    let done = false;
    const saved = log.saved().then(() => (done = true));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(done).toBe(false);
    release();
    await saved;
    expect((await readLog(memory)).objects.length).toBe(2);
  });

  it("tries again with the same bytes, and shows how long the oldest change has waited", async () => {
    const memory = memoryBucket(),
      log = openLog(memory);
    log.addFullCopy(state(5));
    await log.saved();
    expect(log.behindForMs()).toBe(0);
    let failures = 0;
    memory.faults.before = () => {
      failures += 1;
      throw new Error("unreachable");
    };
    log.add([commit(6)], state(6));
    await vi.waitFor(() => expect(failures).toBeGreaterThan(3));
    expect(String(log.problem)).toContain("unreachable");
    const behind = log.behindForMs();
    expect(behind).toBeGreaterThan(3);
    log.add([commit(7)], state(7));
    expect(log.behindForMs()).toBeGreaterThanOrEqual(behind);
    // The first try after this is stored, but its answer is lost.
    memory.faults.before = undefined;
    let lost = 0;
    memory.faults.after = () => {
      if (lost++ === 0) throw new Error("answer lost");
    };
    await log.saved();
    expect(log.behindForMs()).toBe(0);
    expect(log.problem).toBeUndefined();
    const second = memory.sent.filter(({ name }) => name === logName(1, 2));
    expect(second.length).toBeGreaterThan(4);
    expect(second.every(({ body }) => body.equals(second[0]!.body))).toBe(true);
    expect((await readLog(memory)).end!.place.stamp).toBe(7);
  });

  it("keeps counting while the storage doesn't answer at all", async () => {
    const memory = memoryBucket(),
      log = openLog(memory);
    log.addFullCopy(state(5));
    await log.saved();
    const release = holdWrites(memory);
    log.add([commit(6)], state(6));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(log.problem).toBeUndefined();
    expect(log.behindForMs()).toBeGreaterThan(30);
    release();
    await log.saved();
  });

  it("copies the database again when that failed, and removes each copy", async () => {
    const memory = memoryBucket(),
      paths: string[] = [];
    const log = openLog(memory, {
      fullCopy: async () => {
        const copy = fullCopy(state(5));
        paths.push(copy.path);
        if (paths.length === 1) rmSync(copy.path);
        return { ...copy, remove: () => rmSync(copy.path, { force: true }) };
      },
      limits: { partBytes: 4 },
    });
    log.addFullCopy(state(5));
    await log.saved();
    expect(paths.length).toBe(2);
    expect(paths.filter((path) => existsSync(path))).toEqual([]);
    const [object] = (await readLog(memory)).objects;
    if (object?.kind !== "full") throw new Error("Expected a full copy.");
    const parts = object.parts.map(({ name }) => openObject(KEY, name, memory.objects.get(name)!));
    expect(Buffer.concat(await Promise.all(parts)).toString()).toBe("the whole database");
  });
});

describe("a full copy that fails", () => {
  it("isn't sent again when only its removal failed", async () => {
    const memory = memoryBucket();
    let copies = 0;
    const log = openLog(memory, {
      fullCopy: async () => {
        copies += 1;
        const remove = () => {
          throw new Error("in use");
        };
        return { ...fullCopy(state(5)), remove };
      },
    });
    log.addFullCopy(state(5));
    await log.saved();
    expect(copies).toBe(1);
    expect(log.problem).toBeUndefined();
  });

  it("doesn't send the rest of its parts", async () => {
    const memory = memoryBucket(),
      probe = await open(fullCopy(state(5)).path);
    const read = vi.spyOn(Object.getPrototypeOf(probe) as typeof probe, "read");
    await probe.close();
    cleanups.push(() => read.mockRestore());
    const sentBefore: number[] = [];
    const log = openLog(memory, {
      fullCopy: async () => {
        sentBefore.push(memory.sent.length);
        if (sentBefore.length === 1) read.mockRejectedValueOnce(new Error("can't be read"));
        return fullCopy(state(5), "x".repeat(400));
      },
      limits: { partBytes: 10 },
    });
    log.addFullCopy(state(5));
    await log.saved();
    expect(sentBefore.length).toBe(2);
    expect(sentBefore[1]).toBeLessThan(10);
  });

  it("is gone from this disk once the log is closed", async () => {
    const memory = memoryBucket(),
      copy = fullCopy(state(5)),
      log = openLog(memory, { fullCopy: async () => copy });
    const release = holdWrites(memory);
    log.addFullCopy(state(5));
    const saved = expect(log.saved()).rejects.toThrow("was closed");
    await vi.waitFor(() => expect(memory.sent.length).toBe(1));
    let closed = false;
    const closing = log.close().then(() => (closed = true));
    await saved;
    expect([closed, existsSync(copy.path)]).toEqual([false, true]);
    expect(memory.signals.every((signal) => signal!.aborted)).toBe(true);
    release();
    await closing;
    expect(existsSync(copy.path)).toBe(false);
  });
});

describe("a place that is taken", () => {
  /** A log with a full copy, whose next place another writer takes first. */
  async function takenBy(writer: string | Buffer, link: Partial<LogObject> = {}) {
    const memory = memoryBucket(),
      log = openLog(memory);
    log.addFullCopy(state(5));
    await log.saved();
    const { end } = await readLog(memory);
    const theirs = Buffer.isBuffer(writer)
      ? writer
      : await sealLogObject(KEY, {
          ...end!.place,
          index: 2,
          writer,
          previous: end!.hash,
          stamp: 6,
          nonce: "theirs",
          kind: "commits",
          from: 5,
          commits: [commit(1)],
          ...link,
        } as LogObject);
    memory.objects.set(logName(1, 2), theirs);
    log.add([commit(6)], state(6));
    const error: unknown = await log.saved().catch((reason: unknown) => reason);
    return { memory, log, theirs, error };
  }

  it("stops for good when another server took it", async () => {
    // An object that can't be read is somebody else's too, such as a claim from a later release.
    for (const writer of ["another-server", "this-start", Buffer.from("unreadable")]) {
      const { memory, log, theirs, error } = await takenBy(writer);
      expect(error).toBeInstanceOf(RelayHistoryChangedError);
      expect(log.stopped.reason).toBe(error);
      expect(() => log.add([commit(7)], state(7))).toThrow("taken over");
      expect(() => log.addFullCopy(state(7))).toThrow("taken over");
      await expect(log.saved()).rejects.toBe(error);
      expect(memory.objects.get(logName(1, 2))).toBe(theirs);
      expect(memory.objects.has(logName(1, 3))).toBe(false);
    }
  });

  it("asks for a new start when this disk's last run sent it", async () => {
    const { log, error } = await takenBy("earlier-start");
    expect(String(error)).toContain("Start the server again");
    expect(error).not.toBeInstanceOf(RelayHistoryChangedError);
    expect(log.stopped.aborted).toBe(true);
  });

  it("trusts this disk's last run only when its object fits the log", async () => {
    for (const link of [{ previous: objectHash(Buffer.from("other")) }, { namespace: "other" }]) {
      const { error } = await takenBy("earlier-start", link);
      expect(error).toBeInstanceOf(RelayHistoryChangedError);
    }
  });

  it("doesn't take missing bytes for another server", async () => {
    const memory = memoryBucket(),
      log = openLog(memory);
    log.addFullCopy(state(5));
    await log.saved();
    const { get } = memory.bucket;
    let reads = 0;
    memory.bucket.get = async (name) => (reads++ === 0 ? null : get(name));
    let lost = 0;
    memory.faults.after = () => {
      if (lost++ === 0) throw new Error("answer lost");
    };
    log.add([commit(6)], state(6));
    await log.saved();
    expect(reads).toBe(2);
  });

  it("stops trying when it is closed", async () => {
    const memory = memoryBucket(),
      log = openLog(memory);
    memory.faults.before = () => {
      throw new Error("unreachable");
    };
    log.addFullCopy(state(5));
    const saved = expect(log.saved()).rejects.toThrow("was closed");
    await vi.waitFor(() => expect(memory.sent.length).toBeGreaterThan(2));
    log.close();
    await saved;
    const { length } = memory.sent;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(memory.sent.length).toBe(length);
  });
});
