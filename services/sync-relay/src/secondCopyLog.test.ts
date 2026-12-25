import { randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  ftruncateSync,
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
import { RelayFingerprint } from "./secondCopyFingerprint";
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
import {
  SecondCopyLog,
  type LogEnd,
  type RelayFullCopy,
  type RelayState,
  type SentObjects,
} from "./secondCopyLog";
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

/** This disk's notes, in memory. */
function sentObjects() {
  const notes = new Map<string, string[]>();
  const sent: SentObjects = {
    add: (name, hash) => void notes.set(name, [...(notes.get(name) ?? []), hash]),
    has: (name, hash) => notes.get(name)?.includes(hash) ?? false,
    stored: (name) => {
      for (const other of notes.keys()) if (other < name) notes.delete(other);
    },
  };
  return { sent, notes };
}

const state = (stamp: number, nonce = `nonce-${stamp}`): RelayState => ({ stamp, nonce });
const PAGE = 512;
const commit = (fill: number, pages = 1): RelayCommit => ({
  pages: new Map(Array.from({ length: pages }, (_, at) => [at + 1, Buffer.alloc(PAGE, fill)])),
  databasePages: 9,
});
type Options = ConstructorParameters<typeof SecondCopyLog>[0];
function openLog(memory: Memory, options: Partial<Options> = {}) {
  const log: SecondCopyLog = new SecondCopyLog({
    bucket: memory.bucket,
    key: KEY,
    namespace: "relay",
    generation: 1,
    sent: sentObjects().sent,
    end: null,
    fingerprint: null,
    fullCopy: async () => fullCopy(raise(log, 5)),
    ...options,
    limits: { retryAfterMs: 1, ...options.limits },
  });
  cleanups.push(() => log.close());
  return log;
}
/** The commit that comes right before each full copy. */
function raise(log: SecondCopyLog, stamp: number): RelayState {
  log.add([commit(stamp)], state(stamp));
  return state(stamp);
}
const database = (fill: number) => Buffer.alloc(9 * PAGE, fill);
function fullCopy(at: RelayState, content = database(at.stamp)): RelayFullCopy {
  const path = join(folder(), "full");
  writeFileSync(path, content);
  return { ...at, path, pageSize: PAGE, remove: () => rmSync(path) };
}
/** Worked out from the whole file, without anything that came before. */
function fingerprintOf(path: string, pageSize = PAGE): RelayFingerprint {
  const content = readFileSync(path);
  const fingerprint = new RelayFingerprint(KEY, pageSize, content.length / pageSize);
  fingerprint.read(1, content);
  return fingerprint;
}
/** Reads the log from its start, rebuilds the database, and checks every link and fingerprint. */
async function readLog(memory: Memory, namespace = "relay", pageSize = PAGE) {
  const objects: LogObject[] = [],
    rebuilt = join(folder(), "rebuilt.sqlite"),
    file = openSync(rebuilt, "w+");
  let end: LogEnd | null = null;
  for (const name of await memory.bucket.list(logPrefix(1))) {
    const sealed = memory.objects.get(name)!;
    expect(name).toBe(logName(1, objects.length + 1));
    const object = await openLogObject(KEY, 1, objects.length + 1, sealed);
    assertFollows(namespace, end, object);
    if (object.kind === "commits") for (const each of object.commits) applyRelayCommit(file, each);
    else {
      ftruncateSync(file);
      let at = 0;
      for (const part of object.parts) {
        const sealedPart = memory.objects.get(part.name)!;
        expect(objectHash(sealedPart)).toBe(part.sha256);
        at += writeSync(file, await openObject(KEY, part.name, sealedPart), 0, null, at);
      }
    }
    expect(object.fingerprint).toBe(fingerprintOf(rebuilt, pageSize).value);
    end = { place: object, hash: objectHash(sealed) };
    objects.push(object);
  }
  closeSync(file);
  return { objects, end, rebuilt };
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

/** A log with a full copy, whose next place these bytes take first. This disk may have noted them. */
async function takenBy(
  { noted, unreadable }: { noted: boolean | "unknown"; unreadable?: boolean },
  link: Partial<LogObject> = {},
) {
  const memory = memoryBucket(),
    { sent } = sentObjects(),
    log = openLog(memory, { sent });
  log.addFullCopy(state(4));
  await log.saved();
  const { end } = await readLog(memory);
  const theirs = unreadable
    ? Buffer.from("unreadable")
    : await sealLogObject(KEY, {
        ...end!.place,
        index: 2,
        previous: end!.hash,
        stamp: 6,
        nonce: "theirs",
        kind: "commits",
        from: 5,
        commits: [commit(1)],
        ...link,
      } as LogObject);
  if (noted === "unknown")
    sent.has = () => {
      throw new Error("can't read the notes");
    };
  else if (noted) sent.add(logName(1, 2), objectHash(theirs));
  memory.objects.set(logName(1, 2), theirs);
  log.add([commit(6)], state(6));
  const error: unknown = await log.saved().catch((reason: unknown) => reason);
  return { memory, log, theirs, error };
}

describe("sending the log", () => {
  it("rebuilds the relay's database from what it stored, through failures and a new start", async () => {
    const root = folder(),
      path = join(root, "relay.sqlite"),
      memory = memoryBucket(),
      namespace = randomUUID(),
      { sent } = sentObjects();
    const db = new DatabaseSync(path),
      reader = new RelayCommitReader(path);
    cleanups.push(() => {
      reader.close();
      if (db.isOpen) db.close();
    });
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE notes (id INTEGER PRIMARY KEY, body)");
    db.exec("CREATE TABLE marker (stamp); INSERT INTO marker VALUES (0)");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    reader.hold(db as unknown as SqliteDb);
    let count = 0,
      log: SecondCopyLog;
    const write = (sql: string) => {
      db.exec(sql);
      count += 1;
      log.add([reader.next()!], state(count));
      expect(reader.next()).toBeNull();
    };
    // The relay keeps its state in the database. Here the number of commits is enough.
    const copyDatabase = async (): Promise<RelayFullCopy> => {
      write("UPDATE marker SET stamp = stamp + 1");
      const at = state(count),
        file = join(root, `full-${randomUUID()}`);
      await backup(db, file, { rate: -1 });
      return { ...at, path: file, pageSize: 4_096, remove: () => rmSync(file) };
    };
    // Every third write fails before it is stored, and every fourth loses its answer.
    let writes = 0;
    memory.faults.before = () => {
      if (++writes % 3 === 0) throw new Error("not stored");
    };
    memory.faults.after = () => {
      if (writes % 4 === 0) throw new Error("answer lost");
    };
    const options = { namespace, sent, fullCopy: copyDatabase, limits: { partBytes: 8_192 } };
    log = openLog(memory, options);
    log.addFullCopy(state(0));
    await log.saved();
    for (let round = 0; round < 12; round += 1) {
      write(`INSERT INTO notes (body) VALUES (randomblob(${round * 1_500}))`);
      if (round % 5 === 0) await log.saved();
    }
    await log.saved();
    log.close();

    // The next start works out the fingerprint of its own database file.
    const { end } = await readLog(memory, namespace, 4_096);
    expect(reader.clear()).toBe(true);
    log = openLog(memory, { ...options, end, fingerprint: fingerprintOf(path, 4_096) });
    write("DELETE FROM notes WHERE id % 2 = 0");
    write("VACUUM");
    await log.saved();
    reader.close();
    db.close();

    const { objects, rebuilt } = await readLog(memory, namespace, 4_096);
    expect(objects.at(-1)!.stamp).toBe(15);
    const [first] = objects;
    expect(first?.kind === "full" && first.parts.length).toBeGreaterThan(1);
    expect(readFileSync(rebuilt).equals(readFileSync(path))).toBe(true);
  });

  it("sends one object at a time, and everything that waits in the next one", async () => {
    const memory = memoryBucket(),
      copies = [5, 10];
    const log = openLog(memory, { fullCopy: async () => fullCopy(raise(log, copies.shift()!)) });
    log.addFullCopy(state(4));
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
      ["full", 10],
    ]);
  });

  it("limits how much goes into one object, and never splits what was added together", async () => {
    const memory = memoryBucket(),
      log = openLog(memory, { limits: { batchBytes: 1_024 } });
    log.addFullCopy(state(4));
    await log.saved();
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
        if (copies++ === 0) return fullCopy(raise(log, 5));
        // The relay goes on. This copy already holds commit 9, though it's too large too. Commit 10 comes after it.
        raise(log, 8);
        log.add([commit(9, 3)], state(9));
        log.add([commit(10)], state(10));
        return fullCopy(state(9));
      },
      limits: { batchBytes: 1_024, commitsBytes: 1_024 },
    });
    log.addFullCopy(state(4));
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
      ["full", 9],
      [[10], 10],
    ]);
  });

  it("makes another full copy when it is asked for one while it makes one", async () => {
    const memory = memoryBucket();
    let copies = 0;
    const log = openLog(memory, {
      fullCopy: async () => {
        const at = raise(log, 5 + copies);
        if (copies++ === 0) log.addFullCopy(at);
        return fullCopy(at);
      },
    });
    log.addFullCopy(state(4));
    await log.saved();
    expect(copies).toBe(1);
    await log.saved();
    expect(copies).toBe(2);
    expect(shape((await readLog(memory)).objects)).toEqual([
      ["full", 5],
      ["full", 6],
    ]);
  });

  it("never copies inside the call that asks for it, and makes one copy for all that ask at once", async () => {
    const memory = memoryBucket();
    let copies = 0;
    const log = openLog(memory, { fullCopy: async () => fullCopy(raise(log, 5 + copies++)) });
    log.addFullCopy(state(4));
    expect(copies).toBe(0);
    log.addFullCopy(state(4));
    await log.saved();
    expect(copies).toBe(1);
  });

  it("covers what was added between two tries with the second one", async () => {
    const memory = memoryBucket();
    let copies = 0,
      goOn!: () => void;
    const held = new Promise<void>((resolve) => (goOn = resolve));
    const log = openLog(memory, {
      fullCopy: async () => {
        const at = raise(log, 5 + copies);
        if (copies++ === 0) {
          log.addFullCopy(at);
          throw new Error("Another program wrote.");
        }
        await held;
        return fullCopy(at);
      },
    });
    log.addFullCopy(state(4));
    let done = false;
    const saved = log.saved().then(() => (done = true));
    await vi.waitFor(() => expect(copies).toBe(2));
    // The first try stored nothing, so whoever waits for it must go on waiting.
    expect([done, String(log.problem)]).toEqual([false, "Error: Another program wrote."]);
    goOn();
    await saved;
    await log.saved();
    expect(copies).toBe(2);
    expect(shape((await readLog(memory)).objects)).toEqual([["full", 6]]);
  });

  it("stops when a full copy holds a state that was never added", async () => {
    for (const at of [state(3), state(6, "other"), state(7), state(9)]) {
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

  it("stops when a full copy has no commit number of its own, also after a failed try", async () => {
    const memory = memoryBucket();
    const again = () => {
      raise(log, 6);
      throw new Error("Another program wrote.");
    };
    // A snapshot from between the two tries also has number 6, but lacks what the other program wrote.
    const copies = [() => raise(log, 5), again, () => state(6)];
    const log = openLog(memory, { fullCopy: async () => fullCopy(copies.shift()!()) });
    log.addFullCopy(state(4));
    await log.saved();
    log.addFullCopy(state(5));
    await expect(log.saved()).rejects.toThrow("The full copy has no commit number of its own");
    expect(shape((await readLog(memory)).objects)).toEqual([["full", 5]]);
  });

  it("needs a full copy unless the database is equal to the end of the log", async () => {
    const memory = memoryBucket(),
      first = openLog(memory);
    first.addFullCopy(state(4));
    await first.saved();
    await first.close();
    const { end, rebuilt } = await readLog(memory);
    const other = join(folder(), "other");
    writeFileSync(other, database(6));
    for (const [at, path] of [
      [end, other],
      [null, rebuilt],
    ] as const)
      expect(() => openLog(memory, { end: at, fingerprint: fingerprintOf(path) })).toThrow(
        "isn't equal to the end",
      );

    const log = openLog(memory, { end, fullCopy: async () => fullCopy(raise(log, 9)) });
    expect(() => log.add([commit(6)], state(6))).toThrow("needs a full copy");
    // An older database can't take the place of what is stored.
    for (const older of [state(4), state(5, "other")])
      expect(() => log.addFullCopy(older)).toThrow("doesn't hold what was already added");
    log.addFullCopy(state(8));
    await log.saved();
    await log.close();
    const next = await readLog(memory);
    const equal = openLog(memory, { end: next.end, fingerprint: fingerprintOf(next.rebuilt) });
    equal.add([commit(10)], state(10));
    await equal.saved();
    expect(shape((await readLog(memory)).objects)).toEqual([
      ["full", 5],
      ["full", 9],
      [[10], 10],
    ]);
  });

  it("refuses commits that leave a gap, and a log without a full copy at its start", async () => {
    const log = openLog(memoryBucket(), { fullCopy: async () => fullCopy(raise(log, 7)) });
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

  it("waits for a full copy that was asked for without a new commit", async () => {
    const memory = memoryBucket(),
      copies = [5, 6];
    const log = openLog(memory, { fullCopy: async () => fullCopy(raise(log, copies.shift()!)) });
    await log.saved();
    log.addFullCopy(state(4));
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
    log.addFullCopy(state(4));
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
    log.addFullCopy(state(4));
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
      content = randomBytes(9 * PAGE),
      paths: string[] = [];
    const log = openLog(memory, {
      fullCopy: async () => {
        const copy = fullCopy(raise(log, 5 + paths.length), content);
        paths.push(copy.path);
        if (paths.length === 1) rmSync(copy.path);
        return { ...copy, remove: () => rmSync(copy.path, { force: true }) };
      },
      limits: { partBytes: 2 * PAGE },
    });
    log.addFullCopy(state(4));
    await log.saved();
    expect(paths.length).toBe(2);
    expect(paths.filter((path) => existsSync(path))).toEqual([]);
    const [object] = (await readLog(memory)).objects;
    if (object?.kind !== "full") throw new Error("Expected a full copy.");
    const parts = object.parts.map(({ name }) => openObject(KEY, name, memory.objects.get(name)!));
    expect(parts.length).toBe(5);
    expect(Buffer.concat(await Promise.all(parts)).equals(content)).toBe(true);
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
        return { ...fullCopy(raise(log, 5)), remove };
      },
    });
    log.addFullCopy(state(4));
    await log.saved();
    expect(copies).toBe(1);
    expect(log.problem).toBeUndefined();
  });

  it.each([
    ["doesn't send the rest of its parts", false],
    ["doesn't wait for a part that the storage keeps refusing", true],
  ])("%s", async (_, refusing) => {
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
        const refused = refusing && sentBefore.length === 1;
        memory.faults.before = () => (refused ? Promise.reject(new Error("refused")) : undefined);
        return fullCopy(raise(log, 4 + sentBefore.length), randomBytes(40 * PAGE));
      },
      limits: { partBytes: PAGE },
    });
    log.addFullCopy(state(4));
    await log.saved();
    expect(sentBefore.length).toBe(2);
    expect(sentBefore[1]).toBeLessThan(10);
  });

  it("is gone from this disk once the log is closed", async () => {
    const memory = memoryBucket(),
      copy = fullCopy(state(5)),
      log = openLog(memory, { fullCopy: async () => ({ ...copy, ...raise(log, 5) }) });
    const release = holdWrites(memory);
    log.addFullCopy(state(4));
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
  it("stops for good when another server took it", async () => {
    // An object that can't be read is somebody else's too, such as a claim from a later release.
    for (const unreadable of [false, true]) {
      const { memory, log, theirs, error } = await takenBy({ noted: false, unreadable });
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
    const { log, error } = await takenBy({ noted: true });
    expect(String(error)).toContain("Start the server again");
    expect(error).not.toBeInstanceOf(RelayHistoryChangedError);
    expect(log.stopped.aborted).toBe(true);
  });

  it("trusts this disk's last run only when its object fits the log", async () => {
    for (const link of [{ previous: objectHash(Buffer.from("other")) }, { namespace: "other" }]) {
      const { error } = await takenBy({ noted: true }, link);
      expect(error).toBeInstanceOf(RelayHistoryChangedError);
    }
  });

  it("doesn't take missing bytes for another server", async () => {
    const memory = memoryBucket(),
      log = openLog(memory);
    log.addFullCopy(state(4));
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
    log.addFullCopy(state(4));
    const saved = expect(log.saved()).rejects.toThrow("was closed");
    await vi.waitFor(() => expect(memory.sent.length).toBeGreaterThan(2));
    log.close();
    await saved;
    const { length } = memory.sent;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(memory.sent.length).toBe(length);
  });
});

describe("this disk's notes", () => {
  it("note each object before its first try, and drop earlier ones once it is stored", async () => {
    const memory = memoryBucket(),
      { sent, notes } = sentObjects(),
      late = "an object of an earlier run that may still arrive";
    sent.add(logName(1, 2), late);
    const known: string[][] = [];
    let failures = 0;
    memory.faults.before = (name) => {
      if (!name.startsWith("log/")) return;
      const body = memory.sent.at(-1)!.body;
      expect(sent.has(name, objectHash(body))).toBe(true);
      known.push([...notes.keys()]);
      if (++failures % 3 !== 0) throw new Error("unreachable");
    };
    const log = openLog(memory, { sent });
    log.addFullCopy(state(4));
    await log.saved();
    for (const stamp of [6, 7]) {
      log.add([commit(stamp)], state(stamp));
      await log.saved();
      // Whoever waited can rely on it: only the newest place is left.
      expect([...notes.keys()]).toEqual([logName(1, stamp - 4)]);
      if (stamp === 6) expect(notes.get(logName(1, 2))).toContain(late);
    }
    const [first, second, third] = [1, 2, 3].map((index) => logName(1, index));
    expect(known).toEqual([
      ...Array.from({ length: 6 }, () => [second, first]),
      ...Array.from({ length: 3 }, () => [second, third]),
    ]);
    // Trying again sends the same bytes, so one note is enough.
    expect(notes.get(third!)!.length).toBe(1);
  });

  it("stop the log when they fail, before anything is sent or confirmed", async () => {
    for (const failing of ["add", "stored"] as const) {
      const memory = memoryBucket(),
        { sent } = sentObjects();
      sent[failing] = () => {
        throw new Error("the disk is full");
      };
      const log = openLog(memory, { sent });
      log.addFullCopy(state(4));
      await expect(log.saved()).rejects.toThrow("the disk is full");
      expect(log.stopped.aborted).toBe(true);
      expect((await memory.bucket.list("log/")).length).toBe(failing === "add" ? 0 : 1);
    }
  });

  it("stop the log when they can't be read, instead of trying again", async () => {
    const { log, error } = await takenBy({ noted: "unknown" });
    expect(String(error)).toContain("can't read the notes");
    expect(log.stopped.reason).toBe(error);
  });

  it("don't name an object that was never sent because the log was closed", async () => {
    const memory = memoryBucket(),
      { sent, notes } = sentObjects(),
      log = openLog(memory, { sent });
    log.addFullCopy(state(4));
    await log.saved();
    log.add([commit(6)], state(6));
    // The object is being sealed now.
    await log.close();
    expect([...notes.keys()]).toEqual([logName(1, 1)]);
    expect(memory.sent.at(-1)!.name).toBe(logName(1, 1));
  });
});
