import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  CACHE_FORMAT,
  createCacheStore,
  createKeptStore,
  type KeptStore,
  type StoreFile,
} from "./keptStore";
import { keptDisk } from "./testKeptDisk";

const SETTINGS = [
  "journal_mode",
  "synchronous",
  "fullfsync",
  "checkpoint_fullfsync",
  "secure_delete",
  "busy_timeout",
];
const insert = (store: KeptStore) =>
  store.transaction((sql) =>
    sql.run("INSERT INTO outbox (origin, account_id, record) VALUES ('o', 'u-1', '{}')", []),
  );

describe("kept.db", () => {
  it("sets each durability setting at open and reads it back", async () => {
    const store = keptDisk().launch();
    const read = await Promise.all(SETTINGS.map((name) => store.read(`PRAGMA ${name}`, [])));
    expect(read.map(([row]) => Object.values(row ?? {})[0])).toEqual(["wal", 2, 1, 1, 1, 5000]);
  });

  it.each(SETTINGS)(
    "refuses to open, writing nothing, when %s doesn't read back as set, and opens once it does",
    async (setting) => {
      const disk = keptDisk();
      disk.ignored.add(setting);
      const store = disk.launch();
      await expect(insert(store)).rejects.toMatchObject({ kind: "refused" });
      expect(disk.rows()).toEqual([]);
      disk.ignored.delete(setting);
      await insert(store);
      expect(disk.rows()).toEqual([1]);
    },
  );

  it("calls a phone not unlocked since it started locked, never damaged, and opens the same file once unlocked", async () => {
    const disk = keptDisk();
    await insert(disk.launch());
    disk.crash();
    const before = readFileSync(disk.path);
    disk.locked = true;
    const store = disk.launch();
    await expect(store.read("SELECT sequence FROM outbox", [])).rejects.toMatchObject({
      kind: "locked",
    });
    expect(readFileSync(disk.path)).toEqual(before);
    disk.locked = false;
    await expect(store.read("SELECT sequence FROM outbox", [])).resolves.toEqual([{ sequence: 1 }]);
  });

  it("calls a damaged file damaged, never replaces it, and starts again only after destroy", async () => {
    const disk = keptDisk();
    writeFileSync(disk.path, "not a database ".repeat(400));
    const before = readFileSync(disk.path);
    const store = disk.launch();
    for (let i = 0; i < 2; i++)
      await expect(insert(store)).rejects.toMatchObject({ kind: "damaged" });
    expect(readFileSync(disk.path)).toEqual(before);
    await store.destroy();
    await insert(store);
    expect(disk.rows()).toEqual([1]);
  });

  it("reopens after the app died mid-transaction, without that transaction's rows, and writes after them", async () => {
    const disk = keptDisk();
    await insert(disk.launch());
    disk.crash();
    // A process inserts more than its page cache holds, so uncommitted pages reach the WAL, then is killed.
    const killed = spawnSync(process.execPath, [
      "--no-warnings",
      "-e",
      `const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]);
      db.exec("PRAGMA cache_size = 1; BEGIN IMMEDIATE");
      const row = db.prepare("INSERT INTO outbox (origin, account_id, record) VALUES ('o', 'u-1', ?)");
      for (let i = 0; i < 200; i++) row.run("x".repeat(4000));
      process.kill(process.pid, "SIGKILL");`,
      disk.path,
    ]);
    // Windows has no signals: a process that kills itself there ends with exit code 1.
    if (process.platform === "win32") expect(killed.status).toBe(1);
    else expect(killed.signal).toBe("SIGKILL");
    expect(statSync(`${disk.path}-wal`).size).toBeGreaterThan(4000);
    const store = disk.launch();
    await expect(store.read("SELECT sequence FROM outbox", [])).resolves.toEqual([{ sequence: 1 }]);
    // The open's checkpoint, which runs after the call that opened the file and ahead of the next, emptied the WAL the
    // killed process left.
    await store.read("SELECT 1", []);
    expect(statSync(`${disk.path}-wal`).size).toBe(0);
    await insert(store);
    expect(disk.rows()).toEqual([1, 2]);
  });

  it("rolls back a failed statement, and calls a failed commit uncertain whether or not it stood", async () => {
    const disk = keptDisk();
    const store = disk.launch();
    disk.failWrites = /INSERT/;
    await expect(insert(store)).rejects.toMatchObject({ kind: "failed" });
    disk.failWrites = null;
    disk.failCommits = { match: /INSERT/, lands: false };
    await expect(insert(store)).rejects.toMatchObject({ kind: "uncertain" });
    expect(disk.rows()).toEqual([]);
    disk.failCommits = { match: /INSERT/, lands: true };
    await expect(insert(store)).rejects.toMatchObject({ kind: "uncertain" });
    expect(disk.rows()).toHaveLength(1);
    // A COMMIT that reports damage says nothing about whether it stood either.
    disk.failCommits = {
      match: /INSERT/,
      lands: true,
      message: "database disk image is malformed",
    };
    await expect(insert(store)).rejects.toMatchObject({ kind: "uncertain" });
    expect(disk.rows()).toHaveLength(2);
    disk.failCommits = null;
    await insert(store);
    expect(disk.rows()).toHaveLength(3);
  });
});

const CHECKPOINT = "PRAGMA wal_checkpoint(TRUNCATE)";

/** A file on Node's SQLite whose connections record each statement, and read `refusing` back as a setting it lacks. */
function recordedFile(refusing: string | null = null) {
  const folder = mkdtempSync(join(tmpdir(), "store-"));
  const open = new Set<DatabaseSync>();
  const calls: string[] = [];
  onTestFinished(() => {
    for (const database of open) database.close();
    rmSync(folder, { recursive: true, force: true });
  });
  const file: StoreFile = {
    open: async () => {
      const database = new DatabaseSync(join(folder, "store.db"));
      open.add(database);
      return {
        exec: async (source) => {
          calls.push(source);
          database.exec(source);
        },
        run: async (source, params) => {
          calls.push(source);
          database.prepare(source).run(...params);
        },
        all: async (source, params) => {
          calls.push(source);
          return source === `PRAGMA ${refusing}` ? [] : database.prepare(source).all(...params);
        },
        close: async () => {
          open.delete(database);
          database.close();
        },
      };
    },
    remove: async () => {},
  };
  return { file, calls };
}
const settingWrites = (calls: readonly string[]) =>
  calls.filter((source) => /^PRAGMA \w+ = /.test(source));

describe("opening a store", () => {
  it("sets kept.db's settings in one call, and empties its WAL after the call that opened it, ahead of the next", async () => {
    const { file, calls } = recordedFile();
    const store = createKeptStore(file);
    await expect(store.read("SELECT 1 AS one", [])).resolves.toEqual([{ one: 1 }]);
    await store.read("SELECT 2 AS two", []);
    const [writes, ...more] = settingWrites(calls);
    expect(more).toEqual([]);
    for (const setting of SETTINGS) expect(writes).toContain(`PRAGMA ${setting} = `);
    expect(calls.filter((source) => source === CHECKPOINT)).toHaveLength(1);
    expect(calls.indexOf("SELECT 1 AS one")).toBeLessThan(calls.indexOf(CHECKPOINT));
    expect(calls.indexOf(CHECKPOINT)).toBeLessThan(calls.indexOf("SELECT 2 AS two"));
  });

  it("refuses kept.db, naming the setting and writing no table, when one setting of the batch isn't taken", async () => {
    const { file, calls } = recordedFile("fullfsync");
    await expect(createKeptStore(file).read("SELECT 1", [])).rejects.toMatchObject({
      kind: "refused",
      message: "kept.db didn't take fullfsync = ON.",
    });
    expect(settingWrites(calls)).toHaveLength(1);
    expect(calls.some((source) => source.includes("CREATE TABLE"))).toBe(false);
    expect(calls).not.toContain(CHECKPOINT);
  });

  it("opens cache.db with its format and tables in one call, and never checkpoints it at open", async () => {
    const { file, calls } = recordedFile();
    const store = createCacheStore(file);
    await store.read("SELECT 1", []);
    await store.transaction((sql) =>
      sql.run("INSERT INTO lists (scope, value) VALUES ('s', '[]')", []),
    );
    await store.read("SELECT 1", []);
    const [settings, tables, ...more] = settingWrites(calls);
    expect(settings).toMatch(/^PRAGMA journal_mode = WAL;/);
    expect(tables?.startsWith(`PRAGMA user_version = ${CACHE_FORMAT};`)).toBe(true);
    expect(tables).toContain("CREATE TABLE IF NOT EXISTS view_rows");
    expect(more).toEqual([]);
    expect(calls.some((source) => source.includes("wal_checkpoint"))).toBe(false);
  });
});
