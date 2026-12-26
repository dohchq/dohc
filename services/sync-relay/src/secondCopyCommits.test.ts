import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildRelayFixture } from "../scripts/build.mjs";
import { initializeRelayDeployment } from "./relayDeployment";
import { applyRelayCommit, RelayCommitReader, RelayCommitsMissedError } from "./secondCopyCommits";
import { openHeldRelay } from "./secondCopyCommits.test-helper";
import type { SqliteDb } from "./storage/types";

const disk = vi.hoisted(() => ({ failing: false }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    fsyncSync(file: number) {
      if (disk.failing) throw new Error("The disk did not flush.");
      fs.fsyncSync(file);
    },
  };
});

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
function folder(): string {
  const root = mkdtempSync(join(tmpdir(), "relay-commits-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
const closing = <T extends { close(): void }>(value: T): T => {
  cleanups.push(() => {
    try {
      value.close();
    } catch {
      /* The test closed it. */
    }
  });
  return value;
};

/** A relay that has started and stopped once, and a copy of its database file from then. */
function stoppedRelay() {
  const root = folder();
  const relayPath = join(root, "volume", "relay.sqlite");
  initializeRelayDeployment({
    configPath: join(root, "deployment.json"),
    relayPath,
    continuityDirectory: join(root, "continuity"),
  });
  const first = openHeldRelay(relayPath);
  first.reader.close();
  first.storage.close();
  return { root, relayPath, copy: copyOf(root, relayPath) };
}
function open(relayPath: string) {
  const relay = openHeldRelay(relayPath);
  closing(relay.storage);
  closing(relay.reader);
  return relay;
}

/** A second database file that changes only by applying commits. */
function copyOf(root: string, path: string) {
  const copyPath = join(root, "copy.sqlite");
  copyFileSync(path, copyPath);
  return {
    path: copyPath,
    applyAll(reader: RelayCommitReader): number {
      const file = openSync(copyPath, "r+");
      try {
        let commits = 0;
        for (let commit = reader.next(); commit; commit = reader.next()) {
          applyRelayCommit(file, commit);
          commits += 1;
        }
        return commits;
      } finally {
        closeSync(file);
      }
    },
  };
}

/** The schema and every row of every table, including SQLite's own. */
function everyRow(db: SqliteDb | DatabaseSync) {
  const rows = (sql: string) => {
    const query = (db as DatabaseSync).prepare(sql);
    query.setReadBigInts(true);
    // Comparing a hash of each stored file is as strict, and much faster than comparing its bytes one by one.
    return query
      .all()
      .map((row) =>
        Object.entries(row).map(([name, value]) => [
          name,
          value instanceof Uint8Array
            ? createHash("sha256").update(value).digest("hex")
            : typeof value === "bigint"
              ? `${value}n`
              : value,
        ]),
      );
  };
  const tables = (db as DatabaseSync)
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY rowid")
    .all()
    .map(({ name }) => String(name));
  return {
    schema: rows("SELECT * FROM sqlite_schema ORDER BY rowid"),
    tables: tables.map((name) => ({ name, rows: rows(`SELECT * FROM "${name}"`) })),
  };
}
function everyRowIn(path: string) {
  const db = new DatabaseSync(path);
  try {
    expect(db.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    return everyRow(db);
  } finally {
    db.close();
  }
}
const stampIn = (db: SqliteDb | DatabaseSync) =>
  Number((db as DatabaseSync).prepare("SELECT stamp FROM sync_relay_continuity").get()!.stamp);

let buildDirectory: string;
let crashFixture: string;
beforeAll(async () => {
  const output = fileURLToPath(new URL("../.output", import.meta.url));
  mkdirSync(output, { recursive: true });
  buildDirectory = mkdtempSync(join(output, "commits-crash-"));
  crashFixture = join(buildDirectory, "commits-crash.js");
  await buildRelayFixture(
    fileURLToPath(new URL("./secondCopyCommits.fixture.ts", import.meta.url)),
    crashFixture,
  );
}, 30_000);
afterAll(() => {
  if (buildDirectory) rmSync(buildDirectory, { recursive: true, force: true });
});

describe("rebuilding a relay from its commits", () => {
  it("matches every row after each commit, and every byte after a clean stop", () => {
    const { relayPath, copy } = stoppedRelay();
    const { storage, owner, reader, db } = open(relayPath);
    copy.applyAll(reader);

    const claim = (id: string) => () =>
      storage.workspaces.claim({ workspaceId: id, ownerUserId: "owner", createdAtMs: 1 });
    const write = (sql: string) => () => owner.write(() => db.exec(sql));
    const steps: [string, () => unknown][] = [
      ["an ordinary write", claim("first")],
      ["a new table", write("CREATE TABLE extra (id INTEGER PRIMARY KEY, body BLOB) STRICT")],
      // More than SQLite's page cache holds, so pages reach the log before the commit does.
      [
        "a large write",
        write(
          "INSERT INTO extra (body) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1500) SELECT randomblob(3000) FROM n",
        ),
      ],
      ["rewriting the same pages", write("UPDATE extra SET body = randomblob(2500)")],
      ["a new column", write("ALTER TABLE extra ADD COLUMN note TEXT NOT NULL DEFAULT 'none'")],
      ["a new index", write("CREATE INDEX extra_note ON extra(note, id)")],
      [
        "a rebuilt table",
        write(
          "CREATE TABLE next (id INTEGER PRIMARY KEY, body BLOB) STRICT; INSERT INTO next SELECT id, body FROM extra WHERE id % 2; DROP TABLE extra; ALTER TABLE next RENAME TO extra",
        ),
      ],
      ["many deleted rows", write("DELETE FROM extra WHERE id > 100")],
      ["a dropped table", write("DROP TABLE extra")],
      ["another ordinary write", claim("last")],
    ];
    for (const [index, [name, step]] of steps.entries()) {
      const before = stampIn(db);
      step();
      expect(copy.applyAll(reader), name).toBe(1);
      expect(stampIn(db), name).toBe(before + 1);
      expect(everyRowIn(copy.path), name).toEqual(everyRow(db));
      // Clearing the log partway starts it again from the top, over what it held.
      if (index % 3 === 2) expect(reader.clear(), name).toBe(true);
    }

    reader.close();
    storage.close();
    expect(existsSync(`${relayPath}-wal`)).toBe(false);
    expect(readFileSync(copy.path).equals(readFileSync(relayPath))).toBe(true);
  });

  it("matches every row after a schema update from an older relay", () => {
    const { root, relayPath } = stoppedRelay();
    const old = new DatabaseSync(relayPath);
    old.exec(`INSERT INTO sync_relay_workspaces (workspace_id, owner_user_id, created_at_ms) VALUES ('trip', 'ana', 0);
      ALTER TABLE sync_relay_log DROP COLUMN relay_admission`);
    old.close();
    const copy = copyOf(root, relayPath);
    const before = everyRowIn(copy.path);

    const { storage, reader, db } = open(relayPath);
    const from = stampOf(copy.path);
    expect(copy.applyAll(reader)).toBe(stampIn(db) - from);
    const updated = everyRow(db);
    expect(updated).not.toEqual(before);
    expect(everyRowIn(copy.path)).toEqual(updated);
    reader.close();
    storage.close();
    expect(readFileSync(copy.path).equals(readFileSync(relayPath))).toBe(true);
  });

  it.each([
    ["before-commit", 81, false],
    ["after-commit", 82, true],
    ["during-large-write", 83, false],
  ])(
    "matches every row after a crash %s, before anything opens the database",
    (point, status, saved) => {
      const { relayPath, copy } = stoppedRelay();
      const child = spawnSync(process.execPath, [crashFixture, relayPath, point], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 45_000,
      });
      expect(child.status, child.stderr).toBe(status);

      // The large write had reached the log without its commit.
      if (point === "during-large-write")
        expect(statSync(`${relayPath}-wal`).size).toBeGreaterThan(5_000_000);

      const from = stampOf(copy.path);
      const reader = closing(new RelayCommitReader(relayPath));
      const commits = copy.applyAll(reader);
      // SQLite recovers the relay by its own rules here.
      const recovered = closing(new DatabaseSync(relayPath));
      expect(commits).toBe(stampIn(recovered) - from);
      const claimed = recovered
        .prepare("SELECT 1 FROM sync_relay_workspaces WHERE workspace_id = 'interrupted'")
        .get();
      expect(claimed !== undefined).toBe(saved);
      expect(everyRowIn(copy.path)).toEqual(everyRow(recovered));

      // The next start holds the log, checkpoints it as openRelayDeployment does, and goes on writing.
      reader.hold(recovered as unknown as SqliteDb);
      recovered.exec("PRAGMA wal_checkpoint(FULL)");
      expect(reader.clear()).toBe(true);
      recovered.exec("UPDATE sync_relay_continuity SET stamp = stamp + 1");
      expect(copy.applyAll(reader)).toBe(1);
      expect(everyRowIn(copy.path)).toEqual(everyRow(recovered));
    },
    60_000,
  );
});

const stampOf = (path: string) => {
  const db = new DatabaseSync(path);
  try {
    return stampIn(db);
  } finally {
    db.close();
  }
};

describe("reading SQLite's log", () => {
  /** A small database with its log held, and a copy from before the first commit. */
  function smallDatabase() {
    const root = folder();
    const path = join(root, "small.sqlite");
    const db = closing(new DatabaseSync(path));
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE notes (id INTEGER PRIMARY KEY, body)");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const copy = copyOf(root, path);
    const reader = closing(new RelayCommitReader(path));
    reader.hold(db as unknown as SqliteDb);
    return { root, path, db, copy, reader };
  }
  const FRAME = 24 + 4096;

  it("takes the same commits as SQLite when the log is cut or changed anywhere", () => {
    const { root, path, db, copy } = smallDatabase();
    for (let n = 1; n <= 4; n += 1)
      db.prepare("INSERT INTO notes (body) VALUES (randomblob(?))").run(n * 1500);
    const log = readFileSync(`${path}-wal`);
    const frames = (log.length - 32) / FRAME;
    expect(frames).toBeGreaterThan(5);

    const damaged: [string, Buffer][] = [["whole", log]];
    const flip = (name: string, at: number) => {
      const bytes = Buffer.from(log);
      bytes[at]! ^= 1;
      damaged.push([name, bytes]);
    };
    for (let at = 0; at < 32; at += 4) flip(`header ${at}`, at);
    for (const length of [0, 20, 32]) damaged.push([`cut at ${length}`, log.subarray(0, length)]);
    for (let frame = 0; frame < frames; frame += 1) {
      const start = 32 + frame * FRAME;
      for (const at of [3, 7, 8, 12, 16, 20, FRAME - 1])
        flip(`frame ${frame} byte ${at}`, start + at);
      for (const length of [10, 3000, FRAME])
        damaged.push([`frame ${frame} cut at ${length}`, log.subarray(0, start + length)]);
    }
    const seen = new Set<number>();
    for (const [name, bytes] of damaged) {
      const crashed = join(root, "crashed.sqlite");
      const rebuilt = join(root, "rebuilt.sqlite");
      copyFileSync(copy.path, crashed);
      copyFileSync(copy.path, rebuilt);
      writeFileSync(`${crashed}-wal`, bytes);
      const reader = new RelayCommitReader(crashed);
      const file = openSync(rebuilt, "r+");
      let commits = 0;
      for (let commit = reader.next(); commit; commit = reader.next()) {
        applyRelayCommit(file, commit);
        commits += 1;
      }
      closeSync(file);
      reader.close();
      const expected = everyRowIn(crashed);
      expect(everyRowIn(rebuilt), name).toEqual(expected);
      expect(commits, name).toBe(expected.tables[0]!.rows.length);
      seen.add(commits);
    }
    expect([...seen].sort()).toEqual([0, 1, 2, 3, 4]);
  });

  it("keeps every commit until it is told to clear", () => {
    const { path, db, reader, copy } = smallDatabase();
    const databaseBytes = readFileSync(path);
    // SQLite clears its log by itself after 1,000 pages.
    for (let n = 0; n < 30; n += 1) db.exec("INSERT INTO notes (body) VALUES (randomblob(300000))");
    expect(statSync(`${path}-wal`).size).toBeGreaterThan(2000 * FRAME);
    expect(readFileSync(path).equals(databaseBytes)).toBe(true);

    expect(() => reader.clear()).toThrow("not read");
    expect(copy.applyAll(reader)).toBe(30);
    const peak = statSync(`${path}-wal`).size;
    expect(reader.clear()).toBe(true);
    // The log starts again over the old frames, which must not be read a second time.
    db.exec("INSERT INTO notes (body) VALUES ('after')");
    expect(statSync(`${path}-wal`).size).toBe(peak);
    expect(copy.applyAll(reader)).toBe(1);
    expect(everyRowIn(copy.path)).toEqual(everyRow(db));
  });

  it("reads everything that is left, and drops the pages when they are too many", () => {
    const { db, reader, copy } = smallDatabase();
    const write = () => db.exec("INSERT INTO notes (body) VALUES (randomblob(50000))");
    expect(reader.rest(1e6)).toEqual([]);
    write();
    write();
    const both = reader.rest(1e6)!;
    expect(both.length).toBe(2);
    expect(reader.logPages).toBe(both[0]!.pages.size + both[1]!.pages.size);
    const file = openSync(copy.path, "r+");
    for (const commit of both) applyRelayCommit(file, commit);
    closeSync(file);
    expect(everyRowIn(copy.path)).toEqual(everyRow(db));

    // Too many pages in one commit, or in all of them together. They count as read, so the log can be cleared.
    for (const limit of [40_000, 80_000]) {
      const before = reader.logPages;
      write();
      write();
      expect(reader.rest(limit)).toBeNull();
      expect(reader.logPages).toBeGreaterThan(before + 24);
      expect(reader.rest(limit)).toEqual([]);
    }
    expect(reader.clear()).toBe(true);
    write();
    const [next] = reader.rest(1e6)!;
    expect(reader.logPages).toBe(next!.pages.size);
  });

  it("goes on while another connection reads older pages", () => {
    const { path, db, reader, copy } = smallDatabase();
    db.exec("INSERT INTO notes (body) VALUES ('one')");
    const other = closing(new DatabaseSync(path, { readOnly: true }));
    other.exec("BEGIN");
    other.prepare("SELECT * FROM notes").all();
    db.exec("INSERT INTO notes (body) VALUES ('two')");
    expect(copy.applyAll(reader)).toBe(2);
    expect(reader.clear()).toBe(false);
    db.exec("INSERT INTO notes (body) VALUES ('three')");
    expect(copy.applyAll(reader)).toBe(1);
    other.exec("COMMIT");
    // This one reads the newest pages from the log, so clearing finishes but SQLite can't start the log again yet.
    other.exec("BEGIN");
    other.prepare("SELECT * FROM notes").all();
    const salts = () => readFileSync(`${path}-wal`).toString("hex", 16, 24);
    const before = salts();
    expect(reader.clear()).toBe(true);
    db.exec("INSERT INTO notes (body) VALUES ('four')");
    expect(salts()).toBe(before);
    expect(copy.applyAll(reader)).toBe(1);
    other.exec("COMMIT");
    expect(reader.clear()).toBe(true);
    db.exec("INSERT INTO notes (body) VALUES ('five')");
    expect(salts()).not.toBe(before);
    expect(copy.applyAll(reader)).toBe(1);
    expect(everyRowIn(copy.path)).toEqual(everyRow(db));
  });

  it("ignores a large write that was rolled back, and a database that shrinks is cut to size", () => {
    const { path, db, reader, copy } = smallDatabase();
    const rollBack = () => {
      const before = statSync(`${path}-wal`).size;
      db.exec("BEGIN; INSERT INTO notes (body) VALUES (randomblob(8000000))");
      expect(statSync(`${path}-wal`).size).toBeGreaterThan(before);
      expect(reader.next()).toBeNull();
      db.exec("ROLLBACK");
      expect(reader.next()).toBeNull();
    };
    rollBack();
    db.exec("INSERT INTO notes (body) VALUES (randomblob(500000))");
    expect(copy.applyAll(reader)).toBe(1);
    rollBack();
    db.exec("DELETE FROM notes; INSERT INTO notes (body) VALUES ('small')");
    expect(copy.applyAll(reader)).toBe(2);
    const large = statSync(copy.path).size;
    db.exec("VACUUM");
    expect(copy.applyAll(reader)).toBe(1);
    expect(statSync(copy.path).size).toBeLessThan(large);
    expect(everyRowIn(copy.path)).toEqual(everyRow(db));
  });

  it("goes on after a restart when the log outlived the last process", () => {
    const { path, db, copy, reader: earlier } = smallDatabase();
    db.exec("INSERT INTO notes (body) VALUES ('one')");
    // Another connection keeps the log from being deleted, and SQLite remembers that all of it was cleared.
    closing(new DatabaseSync(path, { readOnly: true }))
      .prepare("SELECT * FROM notes")
      .all();
    expect(copy.applyAll(earlier)).toBe(1);
    expect(earlier.clear()).toBe(true);
    earlier.close();
    db.close();

    const reader = closing(new RelayCommitReader(path));
    // The commit is still in the log. Applying it again changes nothing.
    expect(copy.applyAll(reader)).toBe(1);
    const reopened = closing(new DatabaseSync(path));
    reader.hold(reopened as unknown as SqliteDb);
    expect(reader.clear()).toBe(true);
    reopened.exec("INSERT INTO notes (body) VALUES ('two')");
    expect(copy.applyAll(reader)).toBe(1);
    expect(everyRowIn(copy.path)).toEqual(everyRow(reopened));
  });

  it("notices when the log it read was deleted before the database was held", () => {
    const { path, db, copy, reader: earlier } = smallDatabase();
    earlier.close();
    db.exec("INSERT INTO notes (body) VALUES ('one')");
    const reader = closing(new RelayCommitReader(path));
    expect(copy.applyAll(reader)).toBe(1);
    // Closing the last connection deletes the log. The reader still has the deleted file open.
    db.close();
    const reopened = closing(new DatabaseSync(path));
    reader.hold(reopened as unknown as SqliteDb);
    reopened.exec("INSERT INTO notes (body) VALUES ('two')");
    expect(() => reader.next()).toThrow(RelayCommitsMissedError);
    expect(() => reader.clear()).toThrow(RelayCommitsMissedError);
  });

  it("refuses to clear a log that SQLite counts differently", () => {
    const { path, db, reader } = smallDatabase();
    db.exec("INSERT INTO notes (body) VALUES ('one')");
    // The reader sees an empty log here, as it would after following the wrong file.
    const elsewhere = closing(new RelayCommitReader(`${path}-other`));
    elsewhere.hold(db as unknown as SqliteDb);
    expect(elsewhere.next()).toBeNull();
    expect(() => elsewhere.clear()).toThrow(RelayCommitsMissedError);
    expect(reader.next()).not.toBeNull();
  });

  it("returns nothing until what a crash left is flushed to disk", () => {
    const { path, db, reader: earlier } = smallDatabase();
    earlier.close();
    db.exec("INSERT INTO notes (body) VALUES ('one')");
    const reader = closing(new RelayCommitReader(path));
    disk.failing = true;
    try {
      expect(() => reader.next()).toThrow("disk");
      expect(() => reader.next()).toThrow("disk");
    } finally {
      disk.failing = false;
    }
    expect(reader.next()).not.toBeNull();
  });

  it("starts over when the first write after opening was rolled back", () => {
    const { path, db, copy } = smallDatabase();
    db.close();
    const reopened = closing(new DatabaseSync(path));
    const reader = closing(new RelayCommitReader(path));
    reader.hold(reopened as unknown as SqliteDb);
    reopened.exec("BEGIN; INSERT INTO notes (body) VALUES (randomblob(8000000))");
    expect(reader.next()).toBeNull();
    reopened.exec("ROLLBACK");
    // SQLite writes the log's header again, with new salts.
    reopened.exec("INSERT INTO notes (body) VALUES ('kept')");
    expect(copy.applyAll(reader)).toBe(1);
    expect(everyRowIn(copy.path)).toEqual(everyRow(reopened));
  });

  it.each([false, true])(
    "notices when something else cleared the log (cleared before: %s)",
    (cleared) => {
      const { db, reader, copy } = smallDatabase();
      db.exec("INSERT INTO notes (body) VALUES ('one')");
      expect(copy.applyAll(reader)).toBe(1);
      if (cleared) {
        expect(reader.clear()).toBe(true);
        db.exec("INSERT INTO notes (body) VALUES ('two')");
        expect(copy.applyAll(reader)).toBe(1);
      }
      db.exec("INSERT INTO notes (body) VALUES ('missed')");
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      expect(() => reader.next()).toThrow(RelayCommitsMissedError);
      db.exec("INSERT INTO notes (body) VALUES ('later')");
      expect(() => reader.next()).toThrow(RelayCommitsMissedError);
      expect(() => reader.clear()).toThrow(RelayCommitsMissedError);
    },
  );

  it("shows by the commit numbers that a relay's first start cleared the log itself", () => {
    const root = folder();
    const relayPath = join(root, "volume", "relay.sqlite");
    initializeRelayDeployment({
      configPath: join(root, "deployment.json"),
      relayPath,
      continuityDirectory: join(root, "continuity"),
    });
    const copy = copyOf(root, relayPath);
    // Deleting old Direct messages clears the log directly (storage/directMessageRemoval.ts), before anyone reads it.
    const { reader, db } = open(relayPath);
    expect(copy.applyAll(reader)).toBeLessThan(stampIn(db));
  });

  it("refuses a database that has no log", () => {
    const db = closing(new DatabaseSync(join(folder(), "plain.sqlite")));
    const reader = new RelayCommitReader("unused");
    expect(() => reader.hold(db as unknown as SqliteDb)).toThrow("WAL mode");
    expect(() => reader.clear()).toThrow("not held");
  });
});
