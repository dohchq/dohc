import { randomInt } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { filesystemSpace } from "./relaySnapshot";
import { RelayCommitReader } from "./secondCopyCommits";
import { LOG_LIMITS, SecondCopyLog } from "./secondCopyLog";
import { SecondCopyNotes } from "./secondCopyStart";
import {
  addNotes,
  after,
  another,
  claim,
  cleanUp,
  clock,
  clone,
  cutLog,
  expectComplete,
  fill,
  fullCopies,
  kinds,
  logNames,
  loseTheCopy,
  marker,
  moment,
  notes,
  outside,
  outsideOnce,
  PAGE,
  ownerOf,
  printed,
  removeFirst,
  RETRY_MS,
  start,
  startAgain,
  startedBefore,
  startOnce,
  write,
  copyOf,
  type Deployment,
  type S3,
} from "./secondCopyStart.test-helper";
import { renewPhoneAppLaunch } from "./storage/phoneApps";
import { RelayWriteOwner } from "./storage/writeOwner";

vi.mock("./relaySnapshot", { spy: true });

beforeAll(startOnce, 60_000);
afterEach(async () => {
  vi.mocked(filesystemSpace).mockReset();
  await cleanUp();
});
afterAll(removeFirst);

const HOUR = 60 * 60_000;
const SECOND = 1_000;
/** The relay waits 5 seconds for another program's lock. Here it waits a moment. */
function impatient() {
  const { exec } = DatabaseSync.prototype;
  vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) {
    return exec.call(
      this,
      sql.startsWith("PRAGMA busy_timeout") ? "PRAGMA busy_timeout = 50" : sql,
    );
  });
}
/** Changes the database and moves the change into its file, so that SQLite's log is empty again. */
const writeAndClear = (db: DatabaseSync) => {
  outside(db);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
};

describe("another program that writes while the relay starts", () => {
  it.each(["schema", "purge"])(
    "a checkpoint between opening commits can't hide an unnumbered %s change",
    async (when) => {
      const { relay, s3 } = await startedBefore();
      const before = await start(relay, s3);
      if (when === "schema") {
        // An unnumbered schema change, then a numbered migration.
        write(
          before,
          "DELETE FROM sync_relay_migrations WHERE migration_id='workspace-membership-removed-v1'",
        );
      } else {
        // Opening recreates the index. The purge then advances sqlite_sequence without changing a row.
        claim(before, "w");
        write(
          before,
          `
          INSERT INTO sync_relay_shares(share_id,workspace_id,granter_user_id,selector_json,created_at_ms)
            VALUES ('s','w','owner','{}',1);
          INSERT INTO sync_relay_share_removals(undo_id,share_id,owner_user_id,expires_at_ms,grants_json,credentials_json,proposals_json)
            VALUES ('u','s','owner',1,'[]','[]','[]');
          CREATE TABLE audit(i INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT UNIQUE);
          INSERT INTO audit(v) VALUES('s');
          CREATE TRIGGER audit_removal BEFORE DELETE ON sync_relay_share_removals BEGIN
            INSERT OR IGNORE INTO audit(v) VALUES(OLD.share_id);
            SELECT RAISE(IGNORE);
          END;
          DROP INDEX idx_sync_relay_link_handoff_codes_result_grant;
        `,
        );
      }
      await before.saved();
      await expectComplete(relay, s3);
      await before.close();
      const other = another(relay);
      if (when === "schema") {
        const original = RelayWriteOwner.prototype.write;
        vi.spyOn(RelayWriteOwner.prototype, "write").mockImplementationOnce(function (
          this: RelayWriteOwner,
          operation,
        ) {
          return original.call(this, () => {
            const result = operation();
            this.db.exec("PRAGMA user_version = 1234567");
            return result;
          });
        });
      }
      const started = await start(relay, s3, (step) => {
        if (step === "schema") {
          const checkpoint = other.prepare("PRAGMA wal_checkpoint(PASSIVE)").get()!;
          expect(checkpoint.log).toBeGreaterThan(0);
          expect(checkpoint.checkpointed).toBe(checkpoint.log);
        }
      });
      const atStart = moment(relay, s3);
      await started.saved();
      const objects = await expectComplete(relay, s3);
      expect(fullCopies(objects)).toBe(2);
      await expectComplete(atStart.relay, await copyOf(atStart.objects));
      expect(notes(relay, "outside")).toEqual([]);
    },
  );

  it("waits for a change after an opening commit before it accepts work", async () => {
    const { relay, s3 } = await startedBefore();
    const before = await start(relay, s3);
    write(before, "DROP INDEX idx_sync_relay_link_handoff_codes_result_grant");
    await before.saved();
    await before.close();
    const other = another(relay);
    let cut: ReturnType<typeof cutLog> | undefined;
    let ready = false;
    const starting = start(relay, s3, (part) => {
      if (part === "purge") {
        writeAndClear(other);
        cut = cutLog(s3);
      }
    }).then((started) => {
      ready = true;
      return started;
    });
    await vi.waitFor(() => expect(cut?.refused).toBeGreaterThan(1), 10_000);
    expect(ready).toBe(false);
    cut!.restore();
    const started = await starting;
    expect(kinds(await expectComplete(relay, s3))).toEqual(["full", "commits", "full"]);
    expect(notes(relay, "outside")).toHaveLength(1);
    await started.saved();
    await expectComplete(relay, s3);
  });

  it("shares one byte limit across opening commits and drops the whole batch on overflow", async () => {
    const { relay, s3 } = await startedBefore();
    const before = await start(relay, s3);
    write(
      before,
      `DROP INDEX idx_sync_relay_link_handoff_codes_result_grant;
      DELETE FROM sync_relay_migrations WHERE migration_id='workspace-membership-removed-v1'`,
    );
    await before.saved();
    await before.close();
    const disk = clone(relay);
    const storage = await copyOf(s3.objects);
    const [batch] = await startAgain(relay, s3);
    if (batch?.kind !== "commits") throw new Error("Expected opening commits.");
    expect(batch.commits).toHaveLength(2);
    // Either commit fits, but the two together don't.
    const limit = LOG_LIMITS.commitsBytes;
    const add = vi.spyOn(SecondCopyLog.prototype, "add");
    try {
      LOG_LIMITS.commitsBytes = Math.max(...batch.commits.map(({ pages }) => pages.size * PAGE));
      expect(kinds(await startAgain(disk, storage))).toEqual(["full"]);
      // Only the full copy's own new number may have reached the sender.
      expect(add.mock.calls.every(([commits]) => commits.length === 1)).toBe(true);
      expect(notes(disk, "outside")).toEqual([]);
    } finally {
      LOG_LIMITS.commitsBytes = limit;
    }
  });

  it("sends no opening commit if opening fails later and recovers at the next start", async () => {
    const { relay, s3 } = await startedBefore();
    const before = await start(relay, s3);
    write(before, "DROP INDEX idx_sync_relay_link_handoff_codes_result_grant");
    await before.saved();
    await before.close();
    const names = logNames(s3);
    const add = vi.spyOn(SecondCopyLog.prototype, "add");
    await expect(
      start(relay, s3, (part) => {
        if (part === "purge") throw new Error("opening failed");
      }),
    ).rejects.toThrow("opening failed");
    expect(add).not.toHaveBeenCalled();
    expect(logNames(s3)).toEqual(names);
    expect(kinds(await startAgain(relay, s3))).toEqual(["full"]);
    expect(await startAgain(relay, s3)).toEqual([]);
  });

  it.each([
    ["before the lock", outside],
    ["before the lock", writeAndClear],
  ])("%s: its change is compared or copied (%#)", async (_, change) => {
    const { relay, s3 } = await startedBefore();
    const other = another(relay);
    after(RelayCommitReader.prototype, "empty", () => change(other));
    expect(kinds(await startAgain(relay, s3))).toEqual(["full"]);
  });

  it("can't write while the database is compared", async () => {
    const { relay, s3 } = await startedBefore();
    const other = another(relay);
    let refused: unknown;
    const { prepare } = DatabaseSync.prototype;
    vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
      this: DatabaseSync,
      sql,
    ) {
      if (sql === "PRAGMA page_size" && this !== other && !refused)
        try {
          outside(other);
        } catch (error) {
          refused = error;
        }
      return prepare.call(this, sql);
    });
    expect(await startAgain(relay, s3)).toEqual([]);
    expect(refused).toMatchObject({ message: "database is locked" });
  });

  it.each([
    ["after the comparison", "continuity", outside],
    ["after the comparison, clearing the log", "continuity", writeAndClear],
    ["while the storage opens", "schema", outside],
    ["while the storage opens, clearing the log", "schema", writeAndClear],
    ["when the storage is open", "purge", outside],
    ["when the storage is open, clearing the log", "purge", writeAndClear],
  ])("%s: one full copy follows", async (_, part, change) => {
    const { relay, s3 } = await startedBefore();
    const other = another(relay);
    const started = await start(relay, s3, (at) => {
      if (at === part) change(other);
    });
    expect(kinds(await expectComplete(relay, s3))).toEqual(["full", "full"]);
    expect(notes(relay, "outside")).toHaveLength(1);
    await started.close();
    expect(await startAgain(relay, s3)).toEqual([]);
  });

  it.each([outside, writeAndClear])(
    "during the last upload: it looks again (%#)",
    async (change) => {
      const { relay, s3 } = await startedBefore();
      const other = another(relay);
      // The first change needs a full copy, and the second comes while that is on its way.
      outside(other);
      after(SecondCopyNotes.prototype, "add", () => change(other));
      await start(relay, s3);
      expect(kinds(await expectComplete(relay, s3))).toEqual(["full", "full", "full"]);
      expect(notes(relay, "outside")).toHaveLength(1);
    },
  );

  it.each(["starts", "runs"])(
    "between the two reads of a look, while the relay %s",
    async (when) => {
      const { relay, s3 } = await startedBefore();
      const other = another(relay);
      const between = () =>
        // The log was read to its end, and the version not yet.
        after(RelayCommitReader.prototype, "rest", () => writeAndClear(other));
      if (when === "starts") between();
      const started = await start(relay, s3);
      if (when === "runs") {
        between();
        claim(started);
        await started.saved();
      }
      expect(fullCopies(await expectComplete(relay, s3))).toBe(2);
      expect(notes(relay, "outside")).toHaveLength(1);
    },
  );

  it("just before a commit of the relay is read: its commit isn't taken for the relay's own", async () => {
    const { relay, s3 } = await startedBefore();
    const started = await start(relay, s3);
    const other = another(relay);
    const add = vi.spyOn(SecondCopyLog.prototype, "add");
    const { rest } = RelayCommitReader.prototype;
    vi.spyOn(RelayCommitReader.prototype, "rest").mockImplementationOnce(function (
      this: RelayCommitReader,
      maxBytes,
    ) {
      // SQLite's log ends with one commit, as the relay expects, but it isn't the relay's.
      writeAndClear(other);
      outside(other);
      return rest.call(this, maxBytes);
    });
    claim(started);
    // The next look would find it too, and hide that this one didn't.
    expect(add).not.toHaveBeenCalled();
    await started.saved();
    expect(fullCopies(await expectComplete(relay, s3))).toBe(2);
  });

  it.each([outside, writeAndClear])(
    "just before SQLite's log is cleared at the end of the start: it waits for another copy (%#)",
    async (change) => {
      const { relay, s3 } = await startedBefore();
      const time = clock();
      const other = another(relay),
        reader = another(relay);
      const { length } = logNames(s3);
      const { clear } = RelayCommitReader.prototype;
      let changed = false;
      vi.spyOn(RelayCommitReader.prototype, "clear").mockImplementation(function (
        this: RelayCommitReader,
      ) {
        if (!changed && logNames(s3).length > length) {
          changed = true;
          reader.exec("COMMIT");
          change(other);
        }
        return clear.call(this);
      });
      const passing = setInterval(() => time.pass(61 * SECOND), 200);
      const started = await start(relay, s3, (part) => {
        if (part !== "schema") return;
        // The log is long, and can't be cleared before the copy is stored.
        reader.exec("BEGIN");
        reader.prepare("SELECT count(*) FROM sync_relay_migrations").get();
        other.exec(`CREATE TABLE long AS SELECT randomblob(${1_100 * PAGE}) AS body`);
      });
      clearInterval(passing);
      expect(changed).toBe(true);
      expect(fullCopies(await expectComplete(relay, s3))).toBe(3);
      // None follows for something that this one already holds.
      await started.saved();
      expect(fullCopies(await expectComplete(relay, s3))).toBe(3);
    },
  );

  it("just before SQLite's log is cleared once more: it waits for another copy", async () => {
    const { relay, s3 } = await startedBefore();
    // The commit that gives a full copy its number makes the log long enough, and the relay clears it right away.
    outsideOnce(
      relay,
      `CREATE TABLE long (body BLOB);
       CREATE TRIGGER lengthen AFTER UPDATE ON sync_relay_continuity
       BEGIN INSERT INTO long VALUES (randomblob(${1_100 * PAGE})); END`,
    );
    const time = clock();
    const other = another(relay);
    const { length } = logNames(s3);
    const { clear } = RelayCommitReader.prototype;
    let clearedBefore = false,
      changed = false;
    vi.spyOn(RelayCommitReader.prototype, "clear").mockImplementation(function (
      this: RelayCommitReader,
    ) {
      if (clearedBefore && !changed && logNames(s3).length > length) {
        changed = true;
        writeAndClear(other);
      }
      const cleared = clear.call(this);
      clearedBefore ||= cleared;
      return cleared;
    });
    const passing = setInterval(() => time.pass(61 * SECOND), 200);
    await start(relay, s3);
    clearInterval(passing);
    expect(changed).toBe(true);
    expect(fullCopies(await expectComplete(relay, s3))).toBe(3);
  });

  it("refuses the start while that program holds the lock, before and after the comparison", async () => {
    const { relay, s3 } = await startedBefore();
    impatient();
    const other = another(relay);
    other.exec("BEGIN IMMEDIATE");
    const before = logNames(s3);
    await expect(start(relay, s3)).rejects.toThrow("Another program is writing");
    other.exec("ROLLBACK");
    expect(logNames(s3)).toEqual(before);

    outside(other);
    vi.mocked(filesystemSpace).mockImplementationOnce(async () => {
      other.exec("BEGIN IMMEDIATE");
      return { free: 1e12, total: 1e12 };
    });
    await expect(start(relay, s3)).rejects.toThrow("a full copy has to wait");
    other.exec("ROLLBACK");
    expect(logNames(s3)).toEqual(before);
    expect(kinds(await startAgain(relay, s3))).toEqual(["full"]);
  }, 30_000);

  it("only copies when that program reads, so that SQLite's log can't be emptied", async () => {
    const { relay: running, s3 } = await startedBefore();
    const started = await start(running, s3);
    claim(started);
    await started.saved();
    const relay = clone(running);
    impatient();
    const other = another(relay);
    other.exec("BEGIN");
    other.prepare("SELECT count(*) FROM sync_relay_migrations").get();
    expect(kinds(await startAgain(relay, s3))).toEqual(["full"]);
    expect(notes(relay, "outside")).toEqual([]);
  }, 30_000);
});

describe("another program that writes while the relay runs", () => {
  it.each([
    ["and nothing follows", outside, 0],
    ["before a commit", outside, 1],
    ["and clears the log before a commit", writeAndClear, 1],
    ["and moves rows", (db: DatabaseSync) => db.exec("VACUUM"), 1],
  ])("%s: a full copy has it", async (_, change, commits) => {
    const { relay, s3 } = await startedBefore();
    const started = await start(relay, s3);
    fill(started, 2, 50);
    write(started, "DROP TABLE filler");
    const other = another(relay);
    change(other);
    for (let n = 0; n < commits; n += 1) claim(started);
    await started.saved();
    expect(fullCopies(await expectComplete(relay, s3))).toBe(2);
    expect(notes(relay, "outside")).toHaveLength(1);
    claim(started);
    await started.saved();
    expect(kinds(await expectComplete(relay, s3)).at(-1)).toBe("commits");
  });

  it.each([
    ["does nothing", 0],
    ["clears the log", 1],
  ])("%s after an open phone app is renewed: the copy has the renewal", async (_, clears) => {
    const { relay, s3 } = await startedBefore();
    const started = await start(relay, s3);
    const { storage } = started;
    const [app, hash] = ["c".repeat(32), "a".repeat(64)];
    storage.workspaces.claim({ workspaceId: "w", ownerUserId: "owner", createdAtMs: 1 });
    write(
      started,
      `INSERT INTO sync_relay_phone_app_approvals VALUES ('${app}', 'owner', 'w', '${hash}', 1, 1);
       INSERT INTO sync_relay_phone_app_launches
         VALUES ('${hash}', 'host', '${app}', 'owner', 'session', 'w', '${hash}', 1, 1000);`,
    );
    // Enough for the relay to clear SQLite's log itself, so that the renewal starts it again.
    fill(started, 2, 1_100);
    await started.saved();
    const other = another(relay);
    const renewal = { launchHash: hash, nowMs: 1, expiresAtMs: 5_000 };
    expect(renewPhoneAppLaunch(storage, renewal)).toBe(true);
    if (clears) other.exec("PRAGMA wal_checkpoint(PASSIVE)");
    claim(started);
    await started.saved();
    // The renewal costs no full copy. The clearing does: the relay can't know that nothing was lost with it.
    expect(fullCopies(await expectComplete(relay, s3))).toBe(1 + clears);
    expect(notes(relay, "outside")).toHaveLength(clears);
  });

  it("just as it stops: the next start finds what nobody looked for", async () => {
    const { relay, s3 } = await startedBefore();
    const other = another(relay);
    const started = await start(relay, s3);
    claim(started);
    await started.saved();
    outside(other);
    await started.close();
    expect(started.storage.failure).toBeUndefined();
    expect(kinds(await startAgain(relay, s3))).toEqual(["full"]);
  });

  it("while its change is missed by every check: the next start still finds it", async () => {
    const { relay, s3 } = await startedBefore();
    const other = another(relay);
    const started = await start(relay, s3);
    // As if SQLite had said that nobody else wrote.
    const { db } = ownerOf(started);
    const [{ data_version: version }] = db.prepare("PRAGMA data_version").all() as [
      { data_version: number },
    ];
    const statement = Object.getPrototypeOf(db.prepare("SELECT 1")) as {
      get: () => Record<string, unknown> | undefined;
    };
    const { get } = statement;
    vi.spyOn(statement, "get").mockImplementation(function (this: unknown, ...input: []) {
      const row = get.apply(this, input);
      return row && "data_version" in row ? { data_version: version } : row;
    });
    writeAndClear(other);
    await started.saved();
    expect(logNames(s3)).toHaveLength(1);
    await started.close();
    vi.restoreAllMocks();
    expect(kinds(await startAgain(relay, s3))).toEqual(["full"]);
  });

  it("holds the lock: the relay tries again until its number can be raised", async () => {
    const { relay, s3 } = await startedBefore();
    const started = await start(relay, s3);
    ownerOf(started).db.exec("PRAGMA busy_timeout = 0");
    const other = another(relay);
    outside(other);
    other.exec("BEGIN IMMEDIATE");
    const raised = vi.spyOn(RelayWriteOwner.prototype, "raise");
    const saved = started.saved();
    await vi.waitFor(() => expect(raised.mock.calls.length).toBeGreaterThan(1), 10_000);
    expect(notes(relay, "outside")).toHaveLength(1);
    other.exec("ROLLBACK");
    await saved;
    expect(fullCopies(await expectComplete(relay, s3))).toBe(2);
  });
});

describe("another program that writes while a full copy is made", () => {
  type Hook = (then: () => void) => void;
  const steps: [string, Hook][] = [
    [
      "after the look",
      (then) =>
        vi.mocked(filesystemSpace).mockImplementationOnce(async () => {
          then();
          return { free: 1e12, total: 1e12 };
        }),
    ],
    ["after the new number", (then) => after(RelayWriteOwner.prototype, "raise", then)],
    ["when the copy is made", (then) => after(RelayCommitReader.prototype, "flush", then)],
    ["after its note", (then) => after(SecondCopyNotes.prototype, "add", then)],
  ];

  it.each(steps)("%s: the storage ends with everything", async (step, hook) => {
    const { relay, s3 } = await startedBefore();
    const time = clock();
    const started = await start(relay, s3);
    const other = another(relay);
    const snapshots: ReturnType<typeof marker>[] = [];
    // A snapshot between two tries must never look like the copy that is stored in the end.
    hook(() => {
      snapshots.push(marker(relay.relayPath));
      writeAndClear(other);
      snapshots.push(marker(relay.relayPath));
      // Another program caused two copies now, so the second waits for a quiet minute.
      setTimeout(() => time.pass(61 * SECOND), 50);
    });
    write(started, "PRAGMA user_version = 7000");
    await started.saved();
    // Nobody may be told so before the second one is stored.
    const thrownAway = step === "after the look" || step === "after the new number";
    if (thrownAway) await expectComplete(relay, s3);
    // A change after the copy was made is only noticed by the next look.
    await started.saved();
    const objects = await expectComplete(relay, s3);
    expect(fullCopies(objects)).toBe(thrownAway ? 2 : 3);
    expect(snapshots).toHaveLength(2);
    for (const { stamp } of snapshots) expect(objects.at(-1)!.stamp).toBeGreaterThan(stamp);
  });
});

describe("another program that keeps writing", () => {
  /** How often another program changed the database in the last 24 hours. */
  const nine = () => Array.from({ length: 9 }, (_, n) => `${Date.now() - HOUR} ${n}`);
  /** Runs this while the relay looks for room, which is the one wait before a full copy gets its number. */
  async function whileLookingForRoom(then: () => void) {
    const { filesystemSpace: real } =
      await vi.importActual<typeof import("./relaySnapshot")>("./relaySnapshot");
    vi.mocked(filesystemSpace).mockImplementationOnce(async (path) => {
      const room = await real(path);
      then();
      return room;
    });
  }
  /** Each change needs a full copy, and the relay stays alive for all of them. */
  async function changeOnce(
    started: Awaited<ReturnType<typeof start>>,
    other: DatabaseSync,
    time: ReturnType<typeof clock>,
  ) {
    outside(other);
    const saved = started.saved();
    time.pass(61 * SECOND);
    await saved;
  }

  it("gets one full copy at once, and the next only after 60 quiet seconds", async () => {
    const { relay, s3 } = await startedBefore();
    const time = clock(),
      lines = printed();
    const started = await start(relay, s3);
    const other = another(relay);
    outside(other);
    await started.saved();
    expect(lines.filter((line) => line.includes("(1 of at most 10 times"))).toHaveLength(1);

    let saved = false;
    outside(other);
    const saving = started.saved().then(() => (saved = true));
    expect(lines.at(-1)).toBe(
      "[sync-relay] Another program changed the relay's database or cleared its log while it was running (2 of at most 10 times in 24 hours). The relay continues after a new full copy, which starts once the database has been left alone for 60 seconds. Stop the other program.",
    );
    const { length } = logNames(s3);
    const { stamp } = marker(relay.relayPath);
    for (let n = 0; n < 2; n += 1) {
      // It isn't quiet for long enough, because the program writes again.
      time.pass(45 * SECOND);
      outside(other);
      await new Promise((resolve) => setTimeout(resolve, 3 * RETRY_MS));
    }
    // Commits of the relay itself don't disturb it, and are all in the copy.
    for (let n = 0; n < 3; n += 1) claim(started);
    expect(saved).toBe(false);
    expect(logNames(s3)).toHaveLength(length);
    expect(marker(relay.relayPath).stamp).toBe(stamp + 3);
    time.pass(61 * SECOND);
    await saving;
    expect(fullCopies(await expectComplete(relay, s3))).toBe(3);
    // However often it wrote meanwhile, that was one full copy.
    expect(notes(relay, "outside")).toHaveLength(2);
  });

  it("waits for quiet again when it writes before the full copy could begin", async () => {
    const { relay, s3 } = await startedBefore();
    const time = clock();
    impatient();
    const started = await start(relay, s3);
    const other = another(relay);
    outside(other);
    other.exec("BEGIN IMMEDIATE");
    outside(other);
    const raise = vi.spyOn(RelayWriteOwner.prototype, "raise");
    const saving = started.saved();
    await vi.waitFor(() => expect(raise).toHaveBeenCalled());
    other.exec("COMMIT");
    const { length } = logNames(s3);
    await new Promise((resolve) => setTimeout(resolve, 4 * RETRY_MS));
    expect(logNames(s3)).toHaveLength(length);
    time.pass(61 * SECOND);
    await saving;
    expect(fullCopies(await expectComplete(relay, s3))).toBe(2);
    expect(notes(relay, "outside")).toHaveLength(2);
  });

  it("counts it too when it only clears SQLite's log, and stops at the limit", async () => {
    const { relay, s3 } = await startedBefore();
    const time = clock();
    addNotes(relay, "outside", nine());
    const started = await start(relay, s3);
    const other = another(relay);
    const clearBetween = async () => {
      claim(started);
      await started.saved();
      // Unlike TRUNCATE, this leaves `data_version` as it is.
      other.exec("PRAGMA wal_checkpoint(PASSIVE)");
      claim(started);
      claim(started);
      const saved = started.saved();
      time.pass(61 * SECOND);
      await saved;
    };
    await clearBetween();
    expect(notes(relay, "outside")).toHaveLength(10);
    expect(fullCopies(await expectComplete(relay, s3))).toBe(2);
    await expect(clearBetween()).rejects.toThrow("The limit is 10");
    await started.close();
  });

  it("goes on with the tenth full copy when it couldn't be read once", async () => {
    const { relay, s3 } = await startedBefore();
    const time = clock();
    addNotes(relay, "outside", nine());
    const started = await start(relay, s3);
    const raised = vi.spyOn(RelayWriteOwner.prototype, "raise");
    loseTheCopy(relay);
    outside(another(relay));
    const saving = started.saved();
    const passing = setInterval(() => time.pass(61 * SECOND), 200);
    await saving;
    clearInterval(passing);
    expect(raised).toHaveBeenCalledTimes(2);
    expect(notes(relay, "outside")).toHaveLength(10);
    expect(fullCopies(await expectComplete(relay, s3))).toBe(2);
  });

  it("counts another change while that copy has to be made again", async () => {
    const { relay, s3 } = await startedBefore();
    const time = clock();
    addNotes(relay, "outside", nine());
    const started = await start(relay, s3);
    const other = another(relay);
    const removed = vi.spyOn(SecondCopyNotes.prototype, "remove");
    loseTheCopy(relay);
    outside(other);
    const saving = expect(started.saved()).rejects.toThrow("The limit is 10");
    time.pass(61 * SECOND);
    await vi.waitFor(
      () => expect(removed).toHaveBeenCalledWith("copying", expect.any(String)),
      10_000,
    );
    expect(notes(relay, "outside")).toHaveLength(10);
    other.exec("PRAGMA wal_checkpoint(PASSIVE)");
    for (let n = 0; n < 2; n += 1) claim(started);
    time.pass(61 * SECOND);
    await saving;
    await started.close();
  });

  it.each([8, 9])(
    "makes one full copy for one change, also when the relay writes while it looks for room (%i before)",
    async (before) => {
      const { relay, s3 } = await startedBefore();
      const time = clock();
      addNotes(relay, "outside", nine().slice(9 - before));
      const started = await start(relay, s3);
      await whileLookingForRoom(() => {
        claim(started);
        write(started, "PRAGMA user_version = 7000");
      });
      await changeOnce(started, another(relay), time);
      claim(started);
      await started.saved();
      expect(vi.mocked(filesystemSpace)).toHaveBeenCalledTimes(1);
      expect(notes(relay, "outside")).toHaveLength(before + 1);
      expect(fullCopies(await expectComplete(relay, s3))).toBe(2);
    },
  );

  it("counts a change once when it comes while the relay looks for room", async () => {
    const { relay, s3 } = await startedBefore();
    const time = clock();
    addNotes(relay, "outside", nine());
    const started = await start(relay, s3);
    const other = another(relay);
    await whileLookingForRoom(() => outside(other));
    // This full copy is the relay's own.
    write(started, "PRAGMA user_version = 7000");
    time.pass(61 * SECOND);
    const saving = started.saved();
    const passing = setInterval(() => time.pass(61 * SECOND), 200);
    await saving;
    clearInterval(passing);
    expect(notes(relay, "outside")).toHaveLength(10);
    expect(fullCopies(await expectComplete(relay, s3))).toBe(2);
  });

  it("never counts an eleventh change, also while it looks for room again", async () => {
    const { relay, s3 } = await startedBefore();
    const time = clock();
    addNotes(relay, "outside", nine());
    const started = await start(relay, s3);
    const other = another(relay);
    const raise = vi.spyOn(RelayWriteOwner.prototype, "raise");
    const removed = vi.spyOn(SecondCopyNotes.prototype, "remove");
    loseTheCopy(relay);
    outside(other);
    const saving = expect(started.saved()).rejects.toThrow("The limit is 10");
    time.pass(61 * SECOND);
    await vi.waitFor(
      () => expect(removed).toHaveBeenCalledWith("copying", expect.any(String)),
      10_000,
    );
    await whileLookingForRoom(() => {
      outside(other);
      claim(started);
    });
    time.pass(61 * SECOND);
    await saving;
    expect(raise).toHaveBeenCalledTimes(1);
    expect(notes(relay, "outside")).toHaveLength(10);
    await started.close();
  });

  it("makes no second copy when something clears SQLite's log just before the new number", async () => {
    const { relay, s3 } = await startedBefore();
    const started = await start(relay, s3);
    const other = another(relay);
    const { raise } = RelayWriteOwner.prototype;
    vi.spyOn(RelayWriteOwner.prototype, "raise").mockImplementationOnce(function (
      this: RelayWriteOwner,
    ) {
      // The commit with the new number then starts SQLite's log again.
      other.exec("PRAGMA wal_checkpoint(PASSIVE)");
      raise.call(this);
    });
    write(started, "PRAGMA user_version = 7000");
    await started.saved();
    claim(started);
    await started.saved();
    expect(fullCopies(await expectComplete(relay, s3))).toBe(2);
    expect(notes(relay, "outside")).toEqual([]);
  });

  it("counts each time that something clears SQLite's log while a full copy is made", async () => {
    const { relay, s3 } = await startedBefore();
    const time = clock();
    const started = await start(relay, s3);
    const other = another(relay);
    const { note } = SecondCopyNotes.prototype;
    let copies = 0;
    vi.spyOn(SecondCopyNotes.prototype, "note").mockImplementation(function (
      this: SecondCopyNotes,
      kind,
      value,
    ) {
      note.call(this, kind, value);
      if (kind !== "copying") return;
      copies += 1;
      other.exec("PRAGMA wal_checkpoint(PASSIVE)");
      for (let n = 0; n < 2; n += 1) claim(started);
    });
    const passing = setInterval(() => time.pass(61 * SECOND), 100);
    write(started, "PRAGMA user_version = 7000");
    const goOn = async () => {
      while (copies < 20) await started.saved();
    };
    await expect(goOn()).rejects.toThrow("The limit is 10");
    clearInterval(passing);
    // The first copy was the relay's own.
    expect(notes(relay, "outside")).toHaveLength(10);
    expect(copies).toBe(11);
    await started.close();
  }, 30_000);

  it("leaves no full copy for another reason either, once there were ten", async () => {
    const { relay, s3 } = await startedBefore();
    const time = clock();
    addNotes(relay, "outside", nine());
    const started = await start(relay, s3);
    await changeOnce(started, another(relay), time);
    expect(notes(relay, "outside")).toHaveLength(10);
    write(started, "PRAGMA user_version = 7000");
    await expect(started.saved()).rejects.toThrow("The limit is 10");
    await started.close();
  });

  it("stops the relay at the eleventh time in 24 hours, also across restarts, and not for longer", async () => {
    const { relay, s3 } = await startedBefore();
    const time = clock(),
      lines = printed();
    const other = another(relay);
    let started = await start(relay, s3);
    for (let n = 1; n <= 10; n += 1) {
      if (n === 6) {
        // A restart doesn't reset the count.
        await started.close();
        started = await start(relay, s3);
      }
      await changeOnce(started, other, time);
      expect(notes(relay, "outside")).toHaveLength(n);
      time.pass(HOUR);
    }
    await expectComplete(relay, s3);
    await started.close();
    // Without another change, a start needs no full copy.
    started = await start(relay, s3);
    const { stamp } = marker(relay.relayPath);
    outside(other);
    const firstAt = Number(notes(relay, "outside")[0]!.split(" ")[0]);
    const again = new Date(firstAt + 24 * HOUR + 59_999).toISOString();
    const words = `Another program changed the relay's database or cleared its log 10 times in 24 hours while it was running. The limit is 10, because each time needs a new full copy. All work is still in the database on this disk. Stop the other program. The relay can start again after ${again.slice(0, 16).replace("T", " ")} UTC.`;
    await expect(started.saved()).rejects.toThrow(words);
    expect(started.storage.failure).toMatchObject({ message: words });
    expect(lines.filter((line) => line.includes("11 of at most"))).toEqual([]);
    expect(() => claim(started)).toThrow("unavailable");
    await started.close();
    expect(marker(relay.relayPath).stamp).toBe(stamp);

    await expect(start(relay, s3)).rejects.toThrow(words);
    expect(notes(relay, "outside")).toHaveLength(10);
    time.pass(firstAt + 24 * HOUR + 61 * SECOND - Date.now());
    // Now nine are left, and the next full copy waits for a quiet minute.
    const starting = start(relay, s3);
    const passing = setInterval(() => time.pass(61 * SECOND), 200);
    await starting;
    clearInterval(passing);
    await expectComplete(relay, s3);
  }, 30_000);

  it("counts a time from a clock that was wrong for no longer than a day", async () => {
    const { relay, s3 } = await startedBefore();
    const time = clock();
    const year = 365 * 24 * HOUR;
    addNotes(relay, "outside", [
      `${Date.now() + year} a`,
      `${Date.now() + year} b`,
      `${Date.now() - 25 * HOUR} c`,
    ]);
    const started = await start(relay, s3);
    outside(another(relay));
    const saving = started.saved();
    time.pass(61 * SECOND);
    await saving;
    const times = notes(relay, "outside").map((note) => Number(note.split(" ")[0]));
    expect(times).toHaveLength(3);
    for (const at of times) expect(at).toBeLessThanOrEqual(Date.now());
    await started.close();
  });
});

describe("random work with another program", () => {
  async function round(relay: Deployment, s3: S3) {
    const other = another(relay);
    let started = await start(relay, s3);
    // The clock moves on, so that nothing waits for a quiet minute, and the limit of a day is never reached.
    for (let step = 0; step < 14; step += 1) {
      const what = randomInt(10);
      if (what < 3) claim(started);
      else if (what === 3) fill(started, 1 + randomInt(4), 1 + randomInt(300));
      else if (what === 4) write(started, "DROP TABLE IF EXISTS filler");
      else if (what === 5) outside(other);
      else if (what === 6) writeAndClear(other);
      else if (what === 7) other.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      else if (what === 8) {
        await started.saved();
        await expectComplete(relay, s3);
      } else {
        await started.close();
        started = await start(relay, s3);
        // Right when the start accepts, before a later look could repair anything.
        await expectComplete(relay, s3);
      }
      if (randomInt(3) === 0) await new Promise((resolve) => setTimeout(resolve, randomInt(20)));
    }
    // A crash with whatever is on its way.
    claim(started);
    const left = moment(relay, s3);
    await started.saved();
    await expectComplete(relay, s3);
    await started.close();
    const storage = await copyOf(left.objects);
    await startAgain(left.relay, storage);
    expect(await startAgain(left.relay, storage)).toEqual([]);
  }

  it("always ends with a copy that has exactly what the relay has", async () => {
    const time = clock();
    const passing = setInterval(() => time.pass(5 * HOUR), 100);
    printed();
    try {
      for (let n = 0; n < 4; n += 1) {
        const { relay, s3 } = await startedBefore();
        await round(relay, s3);
      }
    } finally {
      clearInterval(passing);
    }
  }, 60_000);

  it("never makes a full copy again because the storage was away", async () => {
    const { relay, s3 } = await startedBefore();
    const started = await start(relay, s3);
    const cut = cutLog(s3);
    write(started, "PRAGMA user_version = 7000");
    const raised = vi.spyOn(RelayWriteOwner.prototype, "raise");
    const saved = started.saved();
    await vi.waitFor(() => expect(cut.refused).toBeGreaterThan(2), 10_000);
    cut.restore();
    await saved;
    expect(raised).toHaveBeenCalledTimes(1);
    expect(fullCopies(await expectComplete(relay, s3))).toBe(2);
  });
});
