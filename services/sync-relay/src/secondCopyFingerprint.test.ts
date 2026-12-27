import { randomBytes, randomInt } from "node:crypto";
import { closeSync, copyFileSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { applyRelayCommit, RelayCommitReader } from "./secondCopyCommits";
import { RelayFingerprint } from "./secondCopyFingerprint";
import type { SqliteDb } from "./storage/types";

const KEY = randomBytes(32);
const PAGE = 512;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function folder(): string {
  const root = mkdtempSync(join(tmpdir(), "relay-fingerprint-"));
  roots.push(root);
  return root;
}
/** Worked out from the whole content at once, without any earlier state. */
function fresh(content: Buffer, pageSize = PAGE, key = KEY): RelayFingerprint {
  const fingerprint = new RelayFingerprint(key, pageSize, content.length / pageSize);
  fingerprint.read(1, content);
  return fingerprint;
}
const changed = (content: Buffer, at: number) => {
  const other = Buffer.from(content);
  other[at]! ^= 1;
  return other;
};

describe("the fingerprint of a relay database", () => {
  it.each([512, 4_096, 65_536])("follows SQLite's commits with pages of %i bytes", (pageSize) => {
    const root = folder(),
      path = join(root, "relay.sqlite"),
      copyPath = join(root, "copy.sqlite");
    const db = new DatabaseSync(path),
      reader = new RelayCommitReader(path);
    let copy: number | undefined;
    try {
      db.exec(`PRAGMA page_size = ${pageSize}; PRAGMA journal_mode = WAL`);
      // This test cuts no power, and is much faster without waiting for the disk.
      db.exec("PRAGMA synchronous = OFF");
      db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body)");
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      copyFileSync(path, copyPath);
      copy = openSync(copyPath, "r+");
      reader.hold(db as unknown as SqliteDb);
      const followed = fresh(readFileSync(path), pageSize);
      const sizes: number[] = [];
      const check = () => {
        for (let next = reader.next(); next; next = reader.next()) {
          followed.apply(next);
          applyRelayCommit(copy!, next);
          expect(followed.value).toBe(fresh(readFileSync(copyPath), pageSize).value);
          sizes.push(next.databasePages);
        }
        expect(reader.clear()).toBe(true);
        expect(followed.value).toBe(fresh(readFileSync(path), pageSize).value);
      };
      const insert = db.prepare("INSERT INTO notes (body) VALUES (randomblob(?))");
      for (let round = 0; round < 40; round += 1) {
        const work = randomInt(5);
        if (work < 3) insert.run(randomInt(6 * pageSize));
        else if (work === 3) db.exec("UPDATE notes SET body = randomblob(9) WHERE id % 3 = 0");
        else db.exec("DELETE FROM notes WHERE id % 4 = 1");
        if (round % 4 === 0) check();
      }
      // The database gets smaller, and then larger than before.
      db.exec("DELETE FROM notes");
      db.exec("VACUUM");
      check();
      expect(sizes.at(-1)).toBeLessThan(Math.max(...sizes));
      insert.run(Math.max(...sizes) * pageSize);
      check();
      expect(sizes.at(-1)).toBe(Math.max(...sizes));
    } finally {
      if (copy !== undefined) closeSync(copy);
      reader.close();
      db.close();
    }
  });

  it("counts a page that a commit adds but doesn't write as empty, as the file does", () => {
    const path = join(folder(), "copy");
    const first = randomBytes(2 * PAGE);
    const followed = fresh(first);
    const file = openSync(path, "w+");
    applyRelayCommit(file, {
      pages: new Map([
        [1, first.subarray(0, PAGE)],
        [2, first.subarray(PAGE)],
      ]),
      databasePages: 2,
    });
    // Page 7 is past the new end, so it isn't part of the database.
    const pages = new Map([5, 7].map((page) => [page, randomBytes(PAGE)]));
    for (const commit of [
      { pages, databasePages: 6 },
      { pages: new Map([[1, randomBytes(PAGE)]]), databasePages: 3 },
      { pages: new Map([[2, randomBytes(PAGE)]]), databasePages: 6 },
    ]) {
      applyRelayCommit(file, commit);
      followed.apply(commit);
      expect(followed.value).toBe(fresh(readFileSync(path)).value);
    }
    closeSync(file);
  });

  it("doesn't depend on the order in which pages are read", () => {
    const content = randomBytes(9 * PAGE);
    const fingerprint = new RelayFingerprint(KEY, PAGE, 9);
    for (const page of [7, 1, 4])
      fingerprint.read(page, content.subarray((page - 1) * PAGE, (page + 2) * PAGE));
    expect(fingerprint.value).toBe(fresh(content).value);
    // Reading a page again replaces what it counted before.
    fingerprint.read(2, randomBytes(PAGE));
    expect(fingerprint.value).not.toBe(fresh(content).value);
    fingerprint.read(2, content.subarray(PAGE, 2 * PAGE));
    expect(fingerprint.value).toBe(fresh(content).value);
  });

  it("leaves out only the change counters, which `backup` changes", () => {
    const content = randomBytes(2 * PAGE),
      { value } = fresh(content);
    const same: number[] = [];
    for (let at = 0; at < content.length; at += 1)
      if (fresh(changed(content, at)).value === value) same.push(at);
    expect(same).toEqual([24, 25, 26, 27, 92, 93, 94, 95, 96, 97, 98, 99]);
  });

  it("notices moved, missing and added pages, and another key or page size", () => {
    const content = randomBytes(4 * PAGE),
      [a, b, c, d] = [0, 1, 2, 3].map((page) => content.subarray(page * PAGE, (page + 1) * PAGE));
    const others = [
      fresh(Buffer.concat([a!, c!, b!, d!])),
      fresh(Buffer.concat([a!, b!, c!])),
      fresh(Buffer.concat([content, Buffer.alloc(PAGE)])),
      fresh(content, PAGE, randomBytes(32)),
      fresh(content, 2 * PAGE),
    ].map(({ value }) => value);
    expect(new Set([fresh(content).value, ...others]).size).toBe(6);
  });

  it("leaves out the page at 1 GiB, which SQLite never uses", () => {
    const pageSize = 65_536,
      last = 1024 ** 3 / pageSize + 2;
    const fingerprint = new RelayFingerprint(KEY, pageSize, last);
    let { value } = fingerprint;
    fingerprint.read(last - 1, randomBytes(pageSize));
    expect(fingerprint.value).toBe(value);
    for (const page of [last - 2, last]) {
      fingerprint.read(page, randomBytes(pageSize));
      expect(fingerprint.value).not.toBe(value);
      ({ value } = fingerprint);
    }
  });

  it("refuses bytes that aren't pages of the database", () => {
    const fingerprint = new RelayFingerprint(KEY, PAGE, 3);
    for (const [from, length] of [
      [1, 100],
      [0, PAGE],
      [4, PAGE],
      [3, 2 * PAGE],
      [1.5, PAGE],
    ])
      expect(() => fingerprint.read(from!, Buffer.alloc(length!))).toThrow("aren't pages");
    for (const pages of [0, -1, 1.5])
      expect(() => new RelayFingerprint(KEY, PAGE, pages)).toThrow("whole number of pages");
    const small = { pages: new Map([[1, Buffer.alloc(100)]]), databasePages: 3 };
    expect(() => fingerprint.apply(small)).toThrow("one page size");
    expect(() => new RelayFingerprint(Buffer.alloc(5), PAGE, 1)).toThrow("32 bytes");
  });
});
