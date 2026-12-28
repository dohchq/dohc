import { randomBytes } from "node:crypto";
import { closeSync, copyFileSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { applyRelayCommit, RelayCommitReader, type RelayCommit } from "./secondCopyCommits";
import {
  assertFollows,
  logName,
  logPrefix,
  objectHash,
  openLogObject,
  openObject,
  sealLogObject,
  sealObject,
  type LogContent,
  type LogObject,
  type LogPlace,
} from "./secondCopyFormat";
import type { SqliteDb } from "./storage/types";

const KEY = randomBytes(32);
const NAMESPACE = "a-relay-namespace";
const place = (over: Partial<LogPlace> = {}): LogPlace => ({
  namespace: NAMESPACE,
  generation: 1,
  index: 1,
  previous: "",
  stamp: 10,
  nonce: "nonce-10",
  fingerprint: "9-ab",
  fullCopy: 1,
  ...over,
});
const FULL: LogContent = { kind: "full", parts: [{ name: "full/1", sha256: "ab" }] };
const commit = (page: number, fill: number): RelayCommit => ({
  pages: new Map([[page, Buffer.alloc(4096, fill)]]),
  databasePages: 9,
});

describe("sealed objects", () => {
  it("gives back what was sealed, and shows nothing of it", async () => {
    const secret = Buffer.from("a private sentence ".repeat(50));
    const sealed = await sealObject(KEY, "log/a", secret);
    expect((await openObject(KEY, "log/a", sealed)).equals(secret)).toBe(true);
    expect(sealed.length).toBeLessThan(secret.length);
    for (const text of ["private", "log/a", KEY.toString("latin1")])
      expect(sealed.includes(Buffer.from(text, "latin1"))).toBe(false);
    const again = await sealObject(KEY, "log/a", secret);
    expect(again.subarray(-20).equals(sealed.subarray(-20))).toBe(false);

    const log = await sealLogObject(KEY, { ...place(), ...FULL });
    for (const text of ["a-relay-namespace", "nonce-10", "9-ab", "full/1"])
      expect(log.includes(text)).toBe(false);
  });

  it("seals large content in steps, whole or in pieces", async () => {
    const MiB = 1024 * 1024;
    // Random bytes can't be compressed, and zeros can.
    const content = Buffer.concat([randomBytes(2 * MiB + 1), Buffer.alloc(MiB), randomBytes(7)]);
    const pages = Array.from({ length: Math.ceil(content.length / 4_096) }, (_, at) =>
      content.subarray(at * 4_096, (at + 1) * 4_096),
    );
    const large = [content.subarray(0, 3), content.subarray(3, 5), content.subarray(5)];
    for (const pieces of [content, pages, large, [Buffer.alloc(0), content]]) {
      const sealed = await sealObject(KEY, "log/a", pieces);
      expect(sealed.length).toBeLessThan(2.1 * MiB);
      expect((await openObject(KEY, "log/a", sealed)).equals(content)).toBe(true);
    }
    expect(await openObject(KEY, "log/a", await sealObject(KEY, "log/a", []))).toHaveLength(0);
  });

  it("refuses any changed byte, any cut, another name and another key", async () => {
    const sealed = await sealObject(KEY, "log/a", Buffer.from("content"));
    for (let at = 0; at < sealed.length; at += 1) {
      const changed = Buffer.from(sealed);
      changed[at]! ^= 1;
      await expect(openObject(KEY, "log/a", changed), `byte ${at}`).rejects.toThrow("log/a");
      await expect(openObject(KEY, "log/a", sealed.subarray(0, at)), `cut ${at}`).rejects.toThrow(
        "log/a",
      );
    }
    await expect(openObject(KEY, "log/b", sealed)).rejects.toThrow("misplaced");
    await expect(openObject(randomBytes(32), "log/a", sealed)).rejects.toThrow("different");
  });
});

describe("log objects", () => {
  it("names places so that they sort in the order of the log", () => {
    expect(logName(1, 4211)).toBe("log/000001/000000004211");
    const names = [logName(1, 9), logName(1, 10), logName(1, 999_999_999_999), logName(2, 1)];
    expect([...names].sort()).toEqual(names);
    expect(names[0]!.startsWith(logPrefix(1))).toBe(true);
    for (const index of [0, -1, 1.5, 1e12, Number.NaN])
      expect(() => logName(1, index)).toThrow("Not a place");
    expect(() => logPrefix(1_000_000)).toThrow("Not a place");
  });

  it("rebuilds a database from commits that went through sealed objects", async () => {
    const root = mkdtempSync(join(tmpdir(), "relay-format-"));
    const path = join(root, "relay.sqlite");
    const copyPath = join(root, "copy.sqlite");
    const db = new DatabaseSync(path);
    const reader = new RelayCommitReader(path);
    try {
      db.exec("PRAGMA journal_mode = WAL; CREATE TABLE notes (id INTEGER PRIMARY KEY, body)");
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      copyFileSync(path, copyPath);
      reader.hold(db as unknown as SqliteDb);
      const insert = db.prepare("INSERT INTO notes (body) VALUES (randomblob(?))");
      for (const size of [10, 9_000, 300_000]) insert.run(size);
      db.exec("DELETE FROM notes WHERE id = 3");
      db.exec("VACUUM");
      const commits: RelayCommit[] = [];
      for (let next = reader.next(); next; next = reader.next()) commits.push(next);
      expect(commits.length).toBe(5);

      // Several commits in one object, one in the next, and one object that only keeps the place.
      const batches = [commits.slice(0, 4), commits.slice(4), []];
      const file = openSync(copyPath, "r+");
      let object: LogObject = { ...place(), ...FULL };
      let sealed = await sealLogObject(KEY, object);
      assertFollows(NAMESPACE, null, await openLogObject(KEY, 1, 1, sealed));
      for (const batch of batches) {
        const previous: { place: LogObject; hash: string } = {
          place: object,
          hash: objectHash(sealed),
        };
        const stamp: number = object.stamp + batch.length;
        object = {
          ...place({ index: object.index + 1, previous: previous.hash, stamp }),
          nonce: `nonce-${stamp}`,
          kind: "commits",
          from: object.stamp,
          commits: batch,
        };
        sealed = await sealLogObject(KEY, object);
        const opened = await openLogObject(KEY, 1, object.index, sealed);
        expect(opened).toEqual(object);
        assertFollows(NAMESPACE, previous, opened);
        if (opened.kind === "commits")
          for (const each of opened.commits) applyRelayCommit(file, each);
      }
      closeSync(file);
    } finally {
      reader.close();
      db.close();
    }
    expect(readFileSync(copyPath).equals(readFileSync(path))).toBe(true);
    rmSync(root, { recursive: true, force: true });
  });

  it("keeps a full copy's list of parts", async () => {
    const object: LogObject = { ...place(), ...FULL };
    expect(await openLogObject(KEY, 1, 1, await sealLogObject(KEY, object))).toEqual(object);
  });

  it("refuses an object that was sealed for another place", async () => {
    const content = await openObject(
      KEY,
      logName(1, 1),
      await sealLogObject(KEY, { ...place(), ...FULL }),
    );
    // Only someone with the key could do this.
    for (const [generation, index] of [
      [1, 2],
      [2, 1],
    ] as const) {
      const moved = await sealObject(KEY, logName(generation, index), content);
      await expect(openLogObject(KEY, generation, index, moved)).rejects.toThrow("another place");
    }
  });

  it("refuses a kind it doesn't know, and content that ends early", async () => {
    const claim = { ...place(), kind: "claim" } as unknown as LogObject;
    const header = Buffer.from(JSON.stringify(claim));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(header.length);
    const sealed = await sealObject(KEY, logName(1, 1), Buffer.concat([length, header]));
    await expect(openLogObject(KEY, 1, 1, sealed)).rejects.toThrow("Update dohc");

    const commits: LogObject = { ...place(), kind: "commits", from: 9, commits: [commit(1, 7)] };
    const content = await openObject(KEY, logName(1, 1), await sealLogObject(KEY, commits));
    const cut = await sealObject(KEY, logName(1, 1), content.subarray(0, -1));
    await expect(openLogObject(KEY, 1, 1, cut)).rejects.toThrow("middle of a commit");
  });

  it("refuses pages of different sizes and a key that isn't 32 bytes", async () => {
    const small: RelayCommit = { pages: new Map([[2, Buffer.alloc(512)]]), databasePages: 9 };
    const mixed: LogObject = {
      ...place(),
      kind: "commits",
      from: 8,
      commits: [commit(1, 7), small],
    };
    await expect(sealLogObject(KEY, mixed)).rejects.toThrow("one page size");
    for (const length of [0, 1, 31, 33])
      await expect(sealObject(Buffer.alloc(length), "log/a", Buffer.alloc(1))).rejects.toThrow(
        "32 bytes",
      );
  });
});

describe("the order of the log", () => {
  const start: LogObject = { ...place(), ...FULL };
  const previous = { place: start, hash: objectHash(Buffer.from("the first object")) };
  const next = (over: Partial<LogPlace> = {}, from = 10, count = 2): LogObject => ({
    ...place({ index: 2, previous: previous.hash, stamp: 12, nonce: "nonce-12", ...over }),
    kind: "commits",
    from,
    commits: Array.from({ length: count }, (_, n) => commit(n + 1, n)),
  });
  const full = (over: Partial<LogPlace>): LogObject => ({
    ...place({ index: 2, previous: previous.hash, fullCopy: 2, ...over }),
    ...FULL,
  });

  it("accepts commits, a full copy after missed commits, and an object without changes", () => {
    assertFollows(NAMESPACE, null, start);
    assertFollows(NAMESPACE, previous, next());
    assertFollows(NAMESPACE, previous, next({ fingerprint: "10-cd" }));
    assertFollows(NAMESPACE, previous, next({ stamp: 10, nonce: "nonce-10" }, 10, 0));
    assertFollows(NAMESPACE, previous, full({ stamp: 40, nonce: "nonce-40" }));
  });

  it.each<[string, LogObject | null, LogObject]>([
    ["the start is missing", null, { ...start, index: 2 }],
    ["the start is missing", null, { ...start, previous: "ab" }],
    ["starts with a full copy", null, { ...next({ index: 1, previous: "" }) }],
    ["another relay", start, next({ namespace: "other" })],
    ["another relay", null, { ...start, namespace: "other" }],
    ["another generation", start, next({ generation: 2 })],
    ["doesn't follow", start, next({ index: 3 })],
    ["doesn't follow", start, next({ previous: "ab" })],
    ["commits are missing", start, next({ stamp: 13 }, 11)],
    ["commits are missing", start, next({ stamp: 11 }, 9)],
    ["don't add up", start, next({}, 10, 1)],
    ["don't add up", start, next({}, 10, 3)],
    ["older commit", start, full({ stamp: 9, nonce: "nonce-9" })],
    ["no commit number of its own", start, full({})],
    ["no commit number of its own", start, full({ nonce: "other" })],
    ["names another full copy", null, { ...start, fullCopy: 2 }],
    ["names another full copy", start, next({ fullCopy: 2 })],
    ["names another full copy", start, full({ stamp: 40, fullCopy: 1 })],
    ["different commit", start, next({ stamp: 10, nonce: "other" }, 10, 0)],
    [
      "changed without a commit",
      start,
      next({ stamp: 10, nonce: "nonce-10", fingerprint: "9-cd" }, 10, 0),
    ],
  ])("refuses a log where %s", (problem, before, object) => {
    expect(() => assertFollows(NAMESPACE, before && previous, object)).toThrow(problem);
  });
});
