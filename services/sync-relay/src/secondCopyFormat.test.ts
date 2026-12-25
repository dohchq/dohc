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
const place = (over: Partial<LogPlace> = {}): LogPlace => ({
  namespace: "a-relay-namespace",
  generation: 1,
  index: 1,
  writer: "a-writer",
  previous: "",
  stamp: 10,
  nonce: "nonce-10",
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
    for (const text of ["a-relay-namespace", "a-writer", "nonce-10", "full/1"])
      expect(log.includes(text)).toBe(false);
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

      const file = openSync(copyPath, "r+");
      // Several commits in one object, one in the next, and one object that only keeps the place.
      const batches = [commits.slice(0, 4), commits.slice(4), []];
      for (const [n, batch] of batches.entries()) {
        const object: LogObject = {
          ...place({ index: n + 2 }),
          kind: "commits",
          from: 0,
          commits: batch,
        };
        const opened = await openLogObject(KEY, 1, n + 2, await sealLogObject(KEY, object));
        expect(opened).toEqual(object);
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
    const moved = await sealObject(KEY, logName(1, 2), content);
    await expect(openLogObject(KEY, 1, 2, moved)).rejects.toThrow("another place");
  });
});

describe("the order of the log", () => {
  const start: LogObject = { ...place(), ...FULL };
  const previous = { object: start, hash: objectHash(Buffer.from("the first object")) };
  const next = (over: Partial<LogPlace> = {}, from = 10, count = 2): LogObject => ({
    ...place({ index: 2, previous: previous.hash, stamp: 12, nonce: "nonce-12", ...over }),
    kind: "commits",
    from,
    commits: Array.from({ length: count }, (_, n) => commit(n + 1, n)),
  });
  const full = (over: Partial<LogPlace>): LogObject => ({
    ...place({ index: 2, previous: previous.hash, ...over }),
    ...FULL,
  });

  it("accepts commits, a full copy after missed commits, and an object without changes", () => {
    assertFollows(null, start);
    assertFollows(previous, next());
    assertFollows(previous, next({ writer: "a later start" }));
    assertFollows(previous, next({ stamp: 10, nonce: "nonce-10" }, 10, 0));
    assertFollows(previous, full({ stamp: 40, nonce: "nonce-40" }));
    // A restored database has the same commit number as before.
    assertFollows(previous, full({}));
  });

  it.each<[string, LogObject | null, LogObject]>([
    ["the start is missing", null, next()],
    ["the start is missing", null, { ...start, previous: "ab" }],
    ["starts with a full copy", null, { ...next({ index: 1, previous: "" }) }],
    ["another relay", start, next({ namespace: "other" })],
    ["another relay or generation", start, next({ generation: 2 })],
    ["doesn't follow", start, next({ index: 3 })],
    ["doesn't follow", start, next({ previous: "ab" })],
    ["commits are missing", start, next({ stamp: 13 }, 11)],
    ["commits are missing", start, next({ stamp: 11 }, 9)],
    ["don't add up", start, next({}, 10, 1)],
    ["don't add up", start, next({}, 10, 3)],
    ["older commit", start, full({ stamp: 9, nonce: "nonce-9" })],
    ["different commit", start, full({ nonce: "other" })],
    ["different commit", start, next({ stamp: 10, nonce: "other" }, 10, 0)],
  ])("refuses a log where %s", (problem, before, object) => {
    expect(() => assertFollows(before && previous, object)).toThrow(problem);
  });
});
