import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildRelayFixture } from "../scripts/build.mjs";
import {
  openRelayDeployment,
  startRelayDeployment,
  withRelayDeploymentMaintenance,
  validateRelayDeploymentMarker,
  type DeploymentConfig,
} from "./relayDeployment";
import { filesystemSpace } from "./relaySnapshot";
import { fakeS3 } from "./secondCopyBucket.test-helper";
import { RelayCommitReader } from "./secondCopyCommits";
import { openLogObject } from "./secondCopyFormat";
import { SecondCopyNotes } from "./secondCopyStart";
import {
  addNotes,
  after,
  another,
  change,
  claim,
  cleanUp,
  clock,
  clone,
  copyOf,
  cutLog,
  deployment,
  environment,
  expectComplete,
  fill,
  fullCopies,
  KEY,
  kinds,
  leftCopies,
  logNames,
  loseTheCopy,
  marker,
  moment,
  notes,
  openLog,
  ownerOf,
  outsideOnce,
  PAGE,
  printed,
  removeFirst,
  RETRY_MS,
  start,
  startAgain,
  startedBefore,
  startOnce,
  turnOff,
  turnOn,
  write,
  type Deployment,
  type S3,
  type Started,
} from "./secondCopyStart.test-helper";
import { RelayHistoryChangedError, RelayWriteOwner } from "./storage/writeOwner";

vi.mock("./relaySnapshot", { spy: true });
vi.mock("node:fs", { spy: true });

let output: string, fixture: string;
beforeAll(async () => {
  const outputs = fileURLToPath(new URL("../.output", import.meta.url));
  mkdirSync(outputs, { recursive: true });
  output = mkdtempSync(join(outputs, "second-copy-start-"));
  fixture = join(output, "fixture.js");
  const entry = fileURLToPath(new URL("./secondCopyStart.fixture.ts", import.meta.url));
  await Promise.all([buildRelayFixture(entry, fixture), startOnce()]);
}, 60_000);
afterEach(async () => {
  vi.mocked(filesystemSpace).mockReset();
  await cleanUp();
});
afterAll(() => {
  removeFirst();
  rmSync(output, { recursive: true, force: true });
});

/** Runs a relay in its own process until it stops itself. The log is cut once its first change is stored. */
async function crash(relay: Deployment, s3: S3, point: string) {
  const child = spawn(process.execPath, [fixture, relay.configPath, point], {
    env: { ...process.env, ...environment(s3) },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let errors = "";
  child.stderr!.on("data", (chunk) => (errors += String(chunk)));
  child.on("message", (message) => {
    if (message !== "stored") return;
    cutLog(s3);
    child.send("continue");
  });
  const status = await new Promise((resolve) => child.once("exit", resolve));
  expect(status, errors).toBe(80);
  s3.behavior.fault = undefined;
}
const newestObject = (s3: S3) => {
  const name = logNames(s3).at(-1)!;
  return openLogObject(KEY, 1, Number(name.slice(11)), s3.objects.get(name)!);
};

describe("a relay with a second copy", () => {
  it("copies the database at its first start, then every change, and sends nothing at a restart", async () => {
    const relay = deployment(),
      s3 = await fakeS3();
    let started = await start(relay, s3);
    expect(kinds(await expectComplete(relay, s3))).toEqual(["full"]);
    // Straight after a full copy, with nothing written in between.
    await started.close();
    expect(await startAgain(relay, s3)).toEqual([]);

    started = await start(relay, s3);
    for (const id of ["one", "two"]) claim(started, id);
    await started.saved();
    await expectComplete(relay, s3);
    await started.close();
    expect(await startAgain(relay, s3)).toEqual([]);

    started = await start(relay, s3);
    claim(started, "three");
    await started.saved();
    expect(kinds(await expectComplete(relay, s3)).lastIndexOf("full")).toBe(0);
    await started.close();
    expect(leftCopies(relay)).toEqual([]);
    // Only the newest object's note is still needed.
    expect(notes(relay, "sent")).toEqual([expect.stringContaining(logNames(s3).at(-1)!)]);
  });

  it("sends what an update writes while the database opens", async () => {
    const { relay, s3 } = await startedBefore();
    const started = await start(relay, s3);
    // This update may run twice.
    write(
      started,
      "DELETE FROM sync_relay_migrations WHERE migration_id = 'canvas-list-folders-v1'",
    );
    await started.saved();
    await started.close();
    expect(kinds(await startAgain(relay, s3))).toEqual(["commits"]);
    expect(await startAgain(relay, s3)).toEqual([]);
  });

  it("sends one full copy when opening the database cleared SQLite's log itself", async () => {
    const { relay, s3 } = await startedBefore();
    const started = await start(relay, s3);
    // As on a relay that ran Direct messages. Opening it removes them.
    write(
      started,
      `CREATE TABLE sync_relay_direct_blocks (a);
       INSERT INTO sync_relay_direct_blocks VALUES (zeroblob(50000));
       DELETE FROM sync_relay_migrations WHERE migration_id = 'direct-messages-removed-v1'`,
    );
    await started.saved();
    await started.close();
    expect(kinds(await startAgain(relay, s3))).toEqual(["full"]);
    expect(notes(relay, "outside")).toEqual([]);
  });

  it.each(["crash", "after-commit", "clean-stop"])(
    "sends one full copy when it stopped with unsent changes: %s",
    async (point) => {
      const { relay, s3 } = await startedBefore();
      await crash(relay, s3, point);
      const before = await newestObject(s3);
      const added = await startAgain(relay, s3);
      expect(kinds(added)).toEqual(["full"]);
      // The last commit was not in the relay's own record yet. The start accepts it, then adds one of its own.
      expect(added[0]!.stamp).toBeGreaterThan(before.stamp + 3);
      expect(await startAgain(relay, s3)).toEqual([]);
    },
  );

  it("sends nothing after a crash if everything was stored", async () => {
    const { relay, s3 } = await startedBefore();
    const started = await start(relay, s3);
    fill(started, 3, 100);
    await started.saved();
    expect(await startAgain(clone(relay), s3)).toEqual([]);
  });

  it("doesn't start until everything is stored, also after it was stopped while it waited", async () => {
    const { relay, s3 } = await startedBefore();
    outsideOnce(relay);
    const before = logNames(s3).length;
    for (let round = 0; round < 2; round += 1) {
      const cut = cutLog(s3);
      const child = spawn(process.execPath, [fixture, relay.configPath, "crash"], {
        env: { ...process.env, ...environment(s3) },
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
      let answered = false;
      child.once("message", () => (answered = true));
      await vi.waitFor(() => expect(cut.refused).toBeGreaterThan(1), 10_000);
      expect(answered).toBe(false);
      const stopped = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGKILL");
      await stopped;
      cut.restore();
      expect(logNames(s3).length).toBe(before);
    }
    expect(kinds(await startAgain(relay, s3))).toEqual(["full"]);
  });

  const logSize = (relay: Deployment) => statSync(`${relay.relayPath}-wal`).size;

  it("clears SQLite's log at 1,000 pages as SQLite does, also while the storage is away", async () => {
    const { relay, s3 } = await startedBefore();
    const started = await start(relay, s3);
    const cut = cutLog(s3);
    fill(started, 35, 100);
    expect(logSize(relay)).toBeGreaterThan(1_000 * PAGE);
    expect(logSize(relay)).toBeLessThan(1_300 * PAGE);
    const crashed = clone(relay);
    cut.restore();
    await started.saved();
    expect(fullCopies(await expectComplete(relay, s3))).toBe(1);
    // The changes that were only in memory are in the database file, so a crash loses nothing.
    const other = await startedBefore();
    expect(kinds(await startAgain(crashed, other.s3))).toEqual(["full"]);
  });

  it("sends one full copy when something else cleared SQLite's log", async () => {
    const { relay, s3 } = await startedBefore();
    const started = await start(relay, s3);
    claim(started, "one");
    await started.saved();
    outsideOnce(relay, "PRAGMA wal_checkpoint(TRUNCATE)");
    for (const id of ["two", "three"]) claim(started, id);
    await started.saved();
    claim(started, "four");
    await started.saved();
    expect(kinds(await expectComplete(relay, s3))).toEqual(["full", "commits", "full", "commits"]);
  });

  it.each(["COMMIT", "record"])("never reads SQLite's log again after a failed %s", async (at) => {
    const { relay, s3 } = await startedBefore();
    const started = await start(relay, s3);
    cutLog(s3);
    claim(started, "waits");
    const reads = (["rest", "next", "clear", "flush"] as const).map((name) =>
      vi.spyOn(RelayCommitReader.prototype, name),
    );
    const { exec } = DatabaseSync.prototype;
    let commits = 0;
    const failing = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
      this: DatabaseSync,
      sql,
    ) {
      // The relay commits first, then the record.
      if (sql === "COMMIT" && ++commits === (at === "COMMIT" ? 1 : 2))
        throw new Error("disk I/O error");
      return exec.call(this, sql);
    });
    expect(() => claim(started, "one")).toThrow("disk I/O error");
    failing.mockRestore();
    expect(started.storage.unavailable.aborted).toBe(true);
    expect(() => claim(started, "two")).toThrow("unavailable");
    s3.behavior.fault = undefined;
    // Longer than the sender waits before it tries again.
    await new Promise((resolve) => setTimeout(resolve, 5 * RETRY_MS));
    for (const read of reads) expect(read).not.toHaveBeenCalled();
    await started.close();
    expect(kinds(await startAgain(relay, s3))).toEqual(["full"]);
  });

  it("doesn't read SQLite's log after a write that failed while a full copy was made", async () => {
    const { relay, s3 } = await startedBefore();
    const started = await start(relay, s3);
    const { raise } = RelayWriteOwner.prototype;
    let reads: ReturnType<typeof vi.spyOn> | undefined;
    vi.spyOn(RelayWriteOwner.prototype, "raise").mockImplementation(function (
      this: RelayWriteOwner,
    ) {
      raise.call(this);
      // Now the copy is made, and meanwhile a write of the relay fails.
      this.fail(new Error("disk I/O error"));
      reads = vi.spyOn(RelayCommitReader.prototype, "rest") as never;
    });
    write(started, "PRAGMA user_version = 7");
    await expect(started.saved()).rejects.toThrow("closed");
    await started.close();
    expect(reads).toBeDefined();
    expect(reads).not.toHaveBeenCalled();
    expect(leftCopies(relay)).toEqual([]);
    vi.restoreAllMocks();
    expect(kinds(await startAgain(relay, s3))).toEqual(["full"]);
  });

  it("doesn't read SQLite's log after a write that failed while the relay looked for room", async () => {
    const { relay, s3 } = await startedBefore();
    const started = await start(relay, s3);
    const { filesystemSpace: real } =
      await vi.importActual<typeof import("./relaySnapshot")>("./relaySnapshot");
    let reads: ReturnType<typeof vi.spyOn> | undefined;
    vi.mocked(filesystemSpace).mockImplementationOnce(async (path) => {
      const room = await real(path);
      ownerOf(started).fail(new Error("disk I/O error"));
      reads = vi.spyOn(RelayCommitReader.prototype, "rest") as never;
      return room;
    });
    write(started, "PRAGMA user_version = 7");
    await expect(started.saved()).rejects.toThrow("closed");
    await started.close();
    expect(reads).toBeDefined();
    expect(reads).not.toHaveBeenCalled();
  });

  it("makes a full copy while the relay goes on writing, and adds each commit after it", async () => {
    const { relay, s3 } = await startedBefore();
    const started = await start(relay, s3);
    fill(started, 2, 3_000);
    await started.saved();
    write(started, "PRAGMA user_version = 7");
    claim(started, "asks-for-a-full-copy");
    const asked = marker(relay.relayPath).stamp;
    let writing = true;
    const saved = started.saved().then(() => (writing = false));
    for (let n = 0; writing; n += 1) {
      claim(started, `meanwhile-${n}`);
      if (n % 3 === 0) claim(started, `right-after-${n}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await saved;
    claim(started, "last");
    await started.saved();
    const objects = await expectComplete(relay, s3);
    expect(fullCopies(objects)).toBe(2);
    // It holds commits that were made after it was asked for, and others came after it.
    const { stamp } = objects.findLast(({ kind }) => kind === "full")!;
    expect(stamp).toBeGreaterThan(asked + 1);
    expect(objects.at(-1)!.stamp).toBeGreaterThan(stamp + 1);
  });

  // It writes a page but doesn't raise the relay's commit number, so counting the relay's commits can't show it.
  describe("a commit of the relay without a number", () => {
    async function withOne() {
      const { relay, s3 } = await startedBefore();
      const started = await start(relay, s3);
      claim(started, "one");
      await started.saved();
      const { stamp } = marker(relay.relayPath);
      write(started, "PRAGMA user_version = 7");
      expect(marker(relay.relayPath).stamp).toBe(stamp);
      return { relay, s3, started };
    }

    it.each([
      ["when nothing follows", () => {}],
      ["when another commit follows", (started: Started) => void claim(started, "two")],
    ])("is in the copy before anything counts as saved, %s", async (_, then) => {
      const { relay, s3, started } = await withOne();
      then(started);
      await started.saved();
      expect(fullCopies(await expectComplete(relay, s3))).toBe(2);
      claim(started, "three");
      await started.saved();
      expect(kinds(await expectComplete(relay, s3)).at(-1)).toBe("commits");
      // The relay did this itself, so it doesn't count towards the limit for other programs.
      expect(notes(relay, "outside")).toEqual([]);
    });

    it.each(["right after the start", "after the log was cleared before"])(
      "is never lost when another program clears SQLite's log before the next commit, %s",
      async (when) => {
        const { relay, s3 } = await startedBefore();
        const started = await start(relay, s3);
        if (when !== "right after the start") {
          fill(started, 2, 1_100);
          await started.saved();
        }
        const other = another(relay);
        const { length } = await openLog(s3, marker(relay.relayPath).namespace);
        write(started, "PRAGMA user_version = 1234567");
        // SQLite then starts its log again, and `data_version` stays as it is.
        other.exec("PRAGMA wal_checkpoint(PASSIVE)");
        claim(started);
        await started.saved();
        expect(kinds((await expectComplete(relay, s3)).slice(length))).toContain("full");
      },
    );

    it.each(["a clean stop", "a crash"])("leads to a full copy after %s", async (stop) => {
      const { relay, s3, started } = await withOne();
      const crashed = clone(relay);
      await started.close();
      expect(kinds(await startAgain(stop === "a crash" ? crashed : relay, s3))).toEqual(["full"]);
    });
  });

  describe("a database that changed while the relay was stopped, without a new commit number", () => {
    it("is copied again when its rows moved to other pages", async () => {
      const { relay, s3 } = await startedBefore();
      const started = await start(relay, s3);
      fill(started, 2, 200);
      write(started, "DROP TABLE filler");
      claim(started, "x".repeat(500));
      await started.saved();
      await started.close();
      const { stamp } = marker(relay.relayPath);
      outsideOnce(relay, "VACUUM");
      expect(marker(relay.relayPath).stamp).toBe(stamp);
      const [full] = await startAgain(relay, s3);
      expect(full!.kind).toBe("full");
      expect(full!.stamp).toBeGreaterThan(stamp);
      expect(await startAgain(relay, s3)).toEqual([]);
    });

    it("is copied again when a relay without the copy wrote to it", async () => {
      const { relay, s3 } = await startedBefore();
      turnOff(relay);
      const alone = openRelayDeployment(relay.configPath);
      claim(alone, "without-the-copy");
      alone.storage.close();
      turnOn(relay);
      expect(kinds(await startAgain(relay, s3))).toEqual(["full"]);
    });

    it("is copied again when a program that wrote to it was cut off", async () => {
      const { relay, s3 } = await startedBefore();
      another(relay).exec("PRAGMA user_version = 7");
      // The change is only in SQLite's log.
      const cutOff = clone(relay);
      expect(statSync(`${cutOff.relayPath}-wal`).size).toBeGreaterThan(0);
      expect(kinds(await startAgain(cutOff, s3))).toEqual(["full"]);
    });

    it("needs no copy when it only shrank, grew or has a longer file than it says", async () => {
      const { relay, s3 } = await startedBefore();
      const started = await start(relay, s3);
      write(started, "PRAGMA auto_vacuum = INCREMENTAL");
      fill(started, 2, 400);
      write(started, "DROP TABLE filler");
      await started.saved();
      await expectComplete(relay, s3);
      await started.close();
      expect(await startAgain(relay, s3)).toEqual([]);
      appendFileSync(relay.relayPath, Buffer.alloc(3 * PAGE, 7));
      expect(await startAgain(relay, s3)).toEqual([]);
    });

    it("is refused when its file is shorter than it says, and starts once it's right again", async () => {
      const { relay, s3 } = await startedBefore();
      const whole = readFileSync(relay.relayPath);
      truncateSync(relay.relayPath, whole.length - PAGE);
      const before = logNames(s3);
      await expect(start(relay, s3)).rejects.toThrow(/shorter|malformed/);
      expect(logNames(s3)).toEqual(before);
      writeFileSync(relay.relayPath, whole);
      expect(await startAgain(relay, s3)).toEqual([]);
    });
  });

  it("notices that the disk lost a change that the copy has", async () => {
    const { relay, s3 } = await startedBefore();
    const other = another(relay);
    const started = await start(relay, s3);
    other.exec("PRAGMA user_version = 7");
    const lost = clone(relay);
    await started.saved();
    await started.close();
    // A power cut can take what another program didn't flush. The disk knows the object, and its number is lower.
    addNotes(lost, "sent", notes(relay, "sent"));
    const before = logNames(s3);
    await expect(start(lost, s3)).rejects.toThrow("newer work than this disk");
    expect(logNames(s3)).toEqual(before);
  });

  it("never says saved after a commit that it could not add", async () => {
    const { relay, s3 } = await startedBefore();
    const started = await start(relay, s3);
    write(started, "PRAGMA user_version = 7");
    const rest = vi.spyOn(RelayCommitReader.prototype, "rest").mockImplementationOnce(() => {
      throw new Error("disk I/O error");
    });
    await expect(started.saved()).rejects.toThrow("disk I/O error");
    rest.mockRestore();
    await expect(started.saved()).rejects.toThrow();
    expect(started.storage.failure).toMatchObject({ message: "disk I/O error" });
    expect(() => claim(started, "more")).toThrow("unavailable");
    await started.close();
    expect(kinds(await startAgain(relay, s3))).toEqual(["full"]);
  });

  it("gives up its lock only after it stopped copying", async () => {
    const { relay, s3 } = await startedBefore();
    const started = await start(relay, s3);
    s3.behavior.fault = ({ name }) => (name.startsWith("full/") ? "silent" : undefined);
    write(started, "PRAGMA user_version = 7");
    started.saved().catch(() => {});
    await vi.waitFor(() => expect(leftCopies(relay)).not.toEqual([]), 10_000);
    const closed = started.close();
    expect(() => openRelayDeployment(relay.configPath)).toThrow("locked");
    await closed;
    expect(leftCopies(relay)).toEqual([]);
    s3.behavior.fault = undefined;
    expect(kinds(await startAgain(relay, s3))).toEqual(["full"]);
  });

  it("removes a full copy that a crash left, and nothing that it didn't make", async () => {
    const { relay, s3 } = await startedBefore();
    const left = `relay.sqlite-copy-${randomUUID()}`,
      mine = "relay.sqlite-copy-of-mine";
    const folder = dirname(relay.relayPath);
    addNotes(relay, "copying", [left]);
    for (const name of [left, `${left}-journal`, mine]) writeFileSync(join(folder, name), "left");
    // Also at a start that needs no full copy.
    expect(await startAgain(relay, s3)).toEqual([]);
    expect(leftCopies(relay)).toEqual([mine]);
    expect(notes(relay, "copying")).toEqual([]);
  });

  it("makes no full copy and no new commit on a disk without room, and goes on once there is", async () => {
    const { relay, s3 } = await startedBefore();
    outsideOnce(relay);
    const { stamp } = marker(relay.relayPath);
    const { size } = statSync(relay.relayPath);
    const space = vi.mocked(filesystemSpace);
    space.mockResolvedValue({ free: size + 100e6 - 1, total: 10e9 });
    let started: Started | undefined;
    const starting = start(relay, s3).then((one) => (started = one));
    await vi.waitFor(() => expect(space.mock.calls.length).toBeGreaterThan(1), 10_000);
    expect(started).toBeUndefined();
    expect(leftCopies(relay)).toEqual([]);
    expect(marker(relay.relayPath).stamp).toBeLessThan(stamp + 5);
    const waiting = marker(relay.relayPath).stamp;
    const { length } = space.mock.calls;
    await vi.waitFor(() => expect(space.mock.calls.length).toBeGreaterThan(length), 10_000);
    expect(marker(relay.relayPath).stamp).toBe(waiting);
    space.mockResolvedValue({ free: size + 100e6, total: 10e9 });
    await starting;
    expect(fullCopies(await expectComplete(relay, s3))).toBe(2);
    expect(marker(relay.relayPath).stamp).toBe(waiting + 1);
  });

  it("says every 30 seconds that a change waits for the storage, and why", async () => {
    const { relay, s3 } = await startedBefore();
    const started = await start(relay, s3);
    const lines = printed();
    const timers = vi.spyOn(globalThis, "setInterval");
    s3.behavior.fault = ({ method }) => (method === "PUT" ? 403 : undefined);
    claim(started);
    const [say] = timers.mock.calls.find(([, every]) => every === 30_000)!;
    await vi.waitFor(() => {
      (say as () => void)();
      expect(lines.at(-1)).toContain("answered HTTP 403");
    }, 10_000);
    expect(lines.at(-1)).toContain("The relay's second copy doesn't have everything yet.");
    s3.behavior.fault = undefined;
    await started.saved();
  });

  it("keeps a timer when a change arrives just as the queue empties", async () => {
    const { relay, s3 } = await startedBefore();
    const started = await start(relay, s3);
    const timers = vi.spyOn(globalThis, "setInterval"),
      ended = vi.spyOn(globalThis, "clearInterval");
    let cut: ReturnType<typeof cutLog> | undefined;
    after(SecondCopyNotes.prototype, "stored", () => {
      // Run immediately after the waiter sees an empty queue.
      queueMicrotask(() =>
        queueMicrotask(() => {
          cut = cutLog(s3);
          claim(started);
        }),
      );
    });
    claim(started);
    await started.saved();
    await vi.waitFor(() => expect(cut?.refused).toBeGreaterThan(1), 10_000);
    const active = () =>
      timers.mock.calls.filter(
        ([, every], i) =>
          every === 30_000 &&
          !ended.mock.calls.some(([timer]) => timer === timers.mock.results[i]!.value),
      );
    expect(active()).toHaveLength(1);
    cut!.restore();
    await started.saved();
    expect(active()).toHaveLength(0);
  });

  it("goes on saying it when a later change still waits", async () => {
    const { relay, s3 } = await startedBefore();
    const started = await start(relay, s3);
    const timers = vi.spyOn(globalThis, "setInterval"),
      ended = vi.spyOn(globalThis, "clearInterval");
    let sent = 0;
    s3.behavior.fault = ({ method }) => {
      if (method !== "PUT") return;
      sent += 1;
      if (sent > 1) return 403;
      // The first change is stored. This one isn't, and no time passes until that is noticed.
      const now = performance.now();
      const still = vi.spyOn(performance, "now").mockReturnValue(now);
      setTimeout(() => still.mockRestore(), 100);
      claim(started);
      return;
    };
    claim(started);
    const at = timers.mock.calls.findIndex(([, every]) => every === 30_000);
    await vi.waitFor(() => expect(sent).toBeGreaterThan(2), 10_000);
    expect(ended).not.toHaveBeenCalledWith(timers.mock.results[at]!.value);
    s3.behavior.fault = undefined;
    await started.saved();
    await vi.waitFor(() => expect(ended).toHaveBeenCalledWith(timers.mock.results[at]!.value));
  });

  it.each<[string, (relay: Deployment) => void, string]>([
    [
      "the free room can't be read",
      () => vi.mocked(filesystemSpace).mockRejectedValue(new Error("disk I/O error")),
      "disk I/O error",
    ],
    ["the finished copy can't be read", loseTheCopy, "ENOENT"],
    [
      "the new number can't be committed",
      () => {
        const { raise } = RelayWriteOwner.prototype;
        vi.spyOn(RelayWriteOwner.prototype, "raise").mockImplementation(function (
          this: RelayWriteOwner,
        ) {
          const { exec } = this.db;
          vi.spyOn(this.db, "exec").mockImplementation((sql) => {
            if (sql === "COMMIT") throw new Error("disk I/O error");
            exec.call(this.db, sql);
          });
          raise.call(this);
        });
      },
      "disk I/O error",
    ],
  ])("refuses a start and says why when %s", async (_, fail, words) => {
    const { relay, s3 } = await startedBefore();
    outsideOnce(relay);
    fail(relay);
    const before = logNames(s3);
    await expect(start(relay, s3)).rejects.toThrow(words);
    expect(logNames(s3)).toEqual(before);
    vi.restoreAllMocks();
    vi.mocked(filesystemSpace).mockReset();
    expect(kinds(await startAgain(relay, s3))).toEqual(["full"]);
  });

  it("waits before it copies again when the finished copy can't be read", async () => {
    const { relay, s3 } = await startedBefore();
    const started = await start(relay, s3);
    const time = clock();
    const raised = vi.spyOn(RelayWriteOwner.prototype, "raise");
    loseTheCopy(relay);
    write(started, "PRAGMA user_version = 7");
    const saving = started.saved();
    await new Promise((resolve) => setTimeout(resolve, 10 * RETRY_MS));
    expect(raised).toHaveBeenCalledTimes(1);
    time.pass(61_000);
    await saving;
    expect(raised).toHaveBeenCalledTimes(2);
    await expectComplete(relay, s3);
  });

  it("flushes the log and the database after the copy is made, and before its note", async () => {
    const { relay, s3 } = await startedBefore();
    vi.mocked(fs.openSync).mockClear();
    const started = await start(relay, s3);
    const { calls, results } = vi.mocked(fs.openSync).mock;
    const file = results[calls.findIndex(([path]) => path === relay.relayPath)]!.value as number;
    const order: string[] = [];
    const { fsyncSync } = await vi.importActual<typeof fs>("node:fs");
    vi.mocked(fs.fsyncSync).mockImplementation((handle) => {
      if (handle === file) order.push("database");
      fsyncSync(handle);
    });
    after(RelayWriteOwner.prototype, "raise", () => order.push("number"));
    after(RelayCommitReader.prototype, "flush", () => {
      expect(leftCopies(relay)).toHaveLength(1);
      order.push("log");
    });
    after(SecondCopyNotes.prototype, "add", () => order.push("note"));
    write(started, "PRAGMA user_version = 7");
    await started.saved();
    vi.mocked(fs.fsyncSync).mockReset();
    expect(order).toEqual(["number", "log", "database", "note"]);
  });

  it("refuses a start whose full copy can't be made, and doesn't try again at once while it runs", async () => {
    const { relay, s3 } = await startedBefore();
    const { note } = SecondCopyNotes.prototype;
    let tries = 0;
    vi.spyOn(SecondCopyNotes.prototype, "note").mockImplementation(function (
      this: SecondCopyNotes,
      kind,
      value,
    ) {
      if (kind === "copying") {
        tries += 1;
        throw new Error("disk I/O error");
      }
      note.call(this, kind, value);
    });
    const { relay: other } = await startedBefore();
    outsideOnce(other);
    await expect(start(other, s3)).rejects.toThrow("disk I/O error");
    expect(tries).toBe(1);

    const started = await start(relay, s3);
    const raised = vi.spyOn(RelayWriteOwner.prototype, "raise");
    write(started, "PRAGMA user_version = 7");
    started.saved().catch(() => {});
    await vi.waitFor(() => expect(tries).toBe(2), 10_000);
    await new Promise((resolve) => setTimeout(resolve, 5 * RETRY_MS));
    expect(raised).toHaveBeenCalledTimes(1);
    await started.close();
  });

  it.each(["lock", "read", "version", "compare", "record", "continuity", "schema"])(
    "gives everything back when a start fails at: %s",
    async (stage) => {
      const { relay, s3 } = await startedBefore();
      const closed: string[] = [];
      let failed = false;
      const fail = () => {
        failed = true;
        throw new Error("told to fail");
      };
      const { close, prepare } = DatabaseSync.prototype;
      vi.spyOn(DatabaseSync.prototype, "close").mockImplementation(function (this: DatabaseSync) {
        if (this.location() === relay.relayPath) closed.push("database");
        return close.call(this);
      });
      vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
        this: DatabaseSync,
        sql: string,
      ) {
        if (stage === "record" && sql === "PRAGMA wal_checkpoint(FULL)") fail();
        const statement = prepare.call(this, sql);
        if (stage === "version" && sql === "PRAGMA data_version")
          vi.spyOn(statement, "get").mockImplementation(fail);
        if (stage === "compare" && sql === "PRAGMA page_count" && this.isTransaction) fail();
        return statement;
      });
      if (stage === "read") vi.spyOn(RelayCommitReader.prototype, "empty").mockImplementation(fail);
      const { closeSync } = await vi.importActual<typeof fs>("node:fs");
      const direct = vi.mocked(fs.openSync).mock;
      const isDatabase = (file: number) =>
        direct.results.some(
          ({ value }, at) => value === file && direct.calls[at]![0] === relay.relayPath,
        );
      const handles: number[] = [];
      vi.mocked(fs.closeSync).mockImplementation((file) => {
        if (isDatabase(file)) closed.push("file");
        handles.push(file);
        closeSync(file);
      });
      direct.calls.length = direct.results.length = 0;
      const before = logNames(s3);
      await expect(
        start(relay, s3, (at) => {
          if (at === stage) fail();
        }),
      ).rejects.toThrow("told to fail");
      expect(failed).toBe(true);
      // On Linux, closing the file drops SQLite's locks, so the database has to be closed by then.
      expect(closed).toEqual(stage === "lock" ? ["file"] : ["database", "file"]);
      const opened = direct.results.map(({ value }) => value as number);
      expect(handles.sort()).toEqual(opened.sort());
      expect(logNames(s3)).toEqual(before);
      vi.restoreAllMocks();
      vi.mocked(fs.closeSync).mockReset();
      const added = await startAgain(relay, s3);
      expect(fullCopies(added)).toBe(0);
    },
  );

  it("closes every file when a write failed, and the database file after the database", async () => {
    const { relay, s3 } = await startedBefore();
    vi.mocked(fs.openSync).mockClear();
    vi.mocked(fs.closeSync).mockClear();
    const started = await start(relay, s3);
    const { calls, results } = vi.mocked(fs.openSync).mock;
    const file = results[calls.findIndex(([path]) => path === relay.relayPath)]!.value as number;
    const { db } = ownerOf(started);
    claim(started);
    await started.saved();
    ownerOf(started).fail(new Error("disk I/O error"));
    await started.saved().catch(() => {});
    expect(vi.mocked(fs.closeSync)).not.toHaveBeenCalledWith(file);
    const close = vi.spyOn(db, "close");
    await started.close();
    const closed = vi.mocked(fs.closeSync).mock.calls.map(([one]) => one);
    expect(closed.sort()).toEqual(results.map(({ value }) => value as number).sort());
    expect(close.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(fs.closeSync).mock.invocationCallOrder[
        vi.mocked(fs.closeSync).mock.calls.findIndex(([one]) => one === file)
      ]!,
    );
  });
});

describe("a process that stops while it makes a full copy", () => {
  /** What each point of the table in the design leaves on the disk and in the storage. */
  const points = {
    "after raising the number, before recording it": (left: () => void) => {
      const { exec } = DatabaseSync.prototype;
      const { raise } = RelayWriteOwner.prototype;
      vi.spyOn(RelayWriteOwner.prototype, "raise").mockImplementation(function (
        this: RelayWriteOwner,
      ) {
        const { db } = this;
        const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
          this: DatabaseSync,
          sql,
        ) {
          exec.call(this, sql);
          if (sql === "COMMIT" && (this as unknown) === db) left();
        });
        raise.call(this);
        spy.mockRestore();
      });
    },
    "after recording it, before the copy": (left: () => void) => {
      const { raise } = RelayWriteOwner.prototype;
      vi.spyOn(RelayWriteOwner.prototype, "raise").mockImplementation(function (
        this: RelayWriteOwner,
      ) {
        raise.call(this);
        left();
      });
    },
    "while its parts are sent": (left: () => void, s3: S3) => {
      s3.behavior.fault = ({ method, name }) => {
        if (method === "PUT" && name.startsWith("full/")) {
          s3.behavior.fault = undefined;
          left();
        }
        return undefined;
      };
    },
    "after the copy, before its note": (left: () => void) => {
      const { add } = SecondCopyNotes.prototype;
      vi.spyOn(SecondCopyNotes.prototype, "add").mockImplementation(function (
        this: SecondCopyNotes,
        ...note
      ) {
        left();
        add.apply(this, note);
      });
    },
    "after its note, before it is sent": (left: () => void) => {
      const { add } = SecondCopyNotes.prototype;
      vi.spyOn(SecondCopyNotes.prototype, "add").mockImplementation(function (
        this: SecondCopyNotes,
        ...note
      ) {
        add.apply(this, note);
        left();
      });
    },
    "after it is stored, before the answer": (left: () => void) => {
      const { stored } = SecondCopyNotes.prototype;
      vi.spyOn(SecondCopyNotes.prototype, "stored").mockImplementation(function (
        this: SecondCopyNotes,
        name,
      ) {
        // A start also calls this, for the object that it found.
        if (name.endsWith("2")) left();
        stored.call(this, name);
      });
    },
  };

  it.each(Object.entries(points))("starts again: %s", async (point, leave) => {
    const { relay, s3 } = await startedBefore();
    outsideOnce(relay);
    const all: ReturnType<typeof moment>[] = [];
    leave(() => all.push(moment(relay, s3)), s3);
    const started = await start(relay, s3);
    vi.restoreAllMocks();
    await started.close();
    expect(all).toHaveLength(1);
    const { relay: disk, objects } = all[0]!;
    const storage = await copyOf(objects);
    expect(leftCopies(disk)).toHaveLength(point === "while its parts are sent" ? 1 : 0);
    const raised = marker(disk.relayPath).stamp;
    const added = await startAgain(disk, storage);
    if (point.startsWith("after it is stored")) expect(added).toEqual([]);
    else {
      expect(kinds(added)).toEqual(["full"]);
      expect(added[0]!.stamp).toBeGreaterThan(raised);
    }
    expect(leftCopies(disk)).toEqual([]);
    expect(notes(disk, "copying")).toEqual([]);
  });

  it("starts with an object that arrives late, whichever of two it is", async () => {
    const { relay, s3 } = await startedBefore();
    const started = await start(relay, s3);
    // Two processes die in a row, each just after it noted an object for the same place.
    const sealed: Buffer[] = [];
    const place = `log/000001/${String(logNames(s3).length + 1).padStart(12, "0")}`;
    const objects = new Map(s3.objects);
    let left: Deployment | undefined;
    const { add } = SecondCopyNotes.prototype;
    const dieAfterNote = (disk: Deployment) =>
      vi.spyOn(SecondCopyNotes.prototype, "add").mockImplementationOnce(function (
        this: SecondCopyNotes,
        ...note
      ) {
        add.apply(this, note);
        left = clone(disk);
      });
    dieAfterNote(relay);
    claim(started, "one");
    await started.saved();
    sealed.push(s3.objects.get(place)!);
    const disk = left!;

    const second = await copyOf(objects);
    dieAfterNote(disk);
    await (await start(disk, second)).close();
    sealed.push(second.objects.get(place)!);
    const again = left!;
    // The parts of its full copy arrived before it died.
    for (const [name, body] of second.objects)
      if (name.startsWith("full/")) objects.set(name, body);
    vi.restoreAllMocks();
    expect(notes(again, "sent").filter((note) => note.startsWith(place))).toHaveLength(2);

    for (const late of sealed) {
      const relayLeft = clone(again);
      // It arrives after the start read the log.
      const storage = await copyOf(objects);
      storage.behavior.fault = ({ method, name }) => {
        if (method === "PUT" && name === place && !storage.objects.has(place))
          storage.objects.set(place, late);
        return undefined;
      };
      await expect(start(relayLeft, storage)).rejects.toThrow("arrived late");
      storage.behavior.fault = undefined;
      expect(fullCopies(await startAgain(relayLeft, storage))).toBe(1);
      expect(await startAgain(relayLeft, storage)).toEqual([]);
    }
  });

  it("starts after it noted the very first object but never stored it", async () => {
    const relay = deployment(),
      s3 = await fakeS3();
    const cut = cutLog(s3);
    const starting = start(relay, s3).catch(() => {});
    await vi.waitFor(() => expect(cut.refused).toBeGreaterThan(0), 10_000);
    const disk = clone(relay);
    cut.restore();
    await starting;
    expect(notes(disk, "sent")).toHaveLength(1);
    expect(notes(disk, "log")).toEqual([]);
    expect(kinds(await startAgain(disk, await fakeS3()))).toEqual(["full"]);
  });
});

it("remembers that it used the storage when it died before it noted its first object as stored", async () => {
  const relay = deployment(),
    s3 = await fakeS3();
  let left: ReturnType<typeof moment> | undefined;
  const { stored } = SecondCopyNotes.prototype;
  vi.spyOn(SecondCopyNotes.prototype, "stored").mockImplementationOnce(function (
    this: SecondCopyNotes,
    name,
  ) {
    left = moment(relay, s3);
    stored.call(this, name);
  });
  await start(relay, s3);
  const { relay: disk, objects } = left!;
  expect(notes(disk, "log")).toEqual([]);
  expect(await startAgain(disk, await copyOf(objects))).toEqual([]);
  await expect(start(disk, await fakeS3())).rejects.toThrow("holds nothing of it");
});

describe("another server, or another disk", () => {
  it("stops a running relay whose place was taken, for good", async () => {
    const { relay, s3 } = await startedBefore();
    const other = clone(relay);
    const old = await start(relay, s3);
    // Nothing was written yet, so the copied disk may still continue.
    const taker = await start(other, s3);
    claim(taker, "theirs");
    await taker.saved();
    expect(old.storage.unavailable.aborted).toBe(false);
    claim(old, "ours");
    await expect(old.saved()).rejects.toThrow(RelayHistoryChangedError);
    expect(old.storage.failure).toBeInstanceOf(RelayHistoryChangedError);
    expect(() => claim(old, "more")).toThrow("unavailable");
    await old.close();
    await expect(start(relay, s3)).rejects.toThrow("Another server has continued");
    await expectComplete(other, s3);
  });

  it("refuses a copied disk that got a higher number than the server it was copied from", async () => {
    const { relay, s3 } = await startedBefore();
    const started = await start(relay, s3);
    const copied = clone(relay);
    const old = await start(copied, s3);
    claim(started, "saved");
    await started.saved();
    // The copied disk goes on writing, and only notices once it sends something.
    for (let n = 0; n < 5; n += 1) if (!old.storage.unavailable.aborted) claim(old);
    await old.close();
    expect(marker(copied.relayPath).stamp).toBeGreaterThan(marker(relay.relayPath).stamp);
    const before = logNames(s3);
    await expect(start(copied, s3)).rejects.toThrow("Another server has continued");
    expect(logNames(s3)).toEqual(before);
    await expectComplete(relay, s3);
  });

  it("refuses a copied disk with the same number after a change by another program", async () => {
    const { relay, s3 } = await startedBefore();
    const copied = clone(relay);
    outsideOnce(relay);
    const started = await start(relay, s3);
    const { stamp } = marker(relay.relayPath);
    turnOff(copied);
    const alone = openRelayDeployment(copied.configPath);
    while (marker(copied.relayPath).stamp < stamp) claim(alone);
    alone.storage.close();
    turnOn(copied);
    expect(marker(copied.relayPath).stamp).toBe(stamp);
    await expect(start(copied, s3)).rejects.toThrow("Another server has continued");
    // Also if it knew the object, because the number belongs to another commit.
    addNotes(copied, "sent", notes(relay, "sent"));
    await expect(start(copied, s3)).rejects.toThrow("newer work than this disk");
    await expectComplete(relay, s3);
    await started.close();
  });

  it("gives every full copy a number that no snapshot from before has", async () => {
    const { relay, s3 } = await startedBefore();
    const old = clone(relay);
    const snapshot = marker(old.relayPath);
    outsideOnce(relay);
    const [full] = await startAgain(relay, s3);
    expect(full!.stamp).toBeGreaterThan(snapshot.stamp);
    // What `restore` checks before it puts a snapshot in place.
    const config = JSON.parse(readFileSync(relay.configPath, "utf8")) as DeploymentConfig;
    const now = marker(relay.relayPath);
    const accepts = (path: string) => {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        validateRelayDeploymentMarker(db, config, now.stamp, now.nonce);
      } finally {
        db.close();
      }
    };
    accepts(relay.relayPath);
    expect(() => accepts(old.relayPath)).toThrow("continuity is unavailable");
  });

  it("sends nothing of a database that doesn't match this server's own record", async () => {
    const { relay, s3 } = await startedBefore();
    const other = clone(relay);
    const started = await start(other, await copyOf(s3.objects));
    for (const id of ["one", "two"]) claim(started, id);
    await started.saved();
    await started.close();
    cpSync(other.relayPath, relay.relayPath);
    const before = logNames(s3);
    await expect(start(relay, s3)).rejects.toThrow("continuity is unavailable");
    expect(logNames(s3)).toEqual(before);
  });

  it("doesn't count what this disk noted in another generation", async () => {
    const { relay } = await startedBefore();
    const record = new DatabaseSync(join(relay.continuityDirectory, "continuity.sqlite"));
    record.exec("DELETE FROM second_copy");
    record.close();
    addNotes(relay, "log", ["log/000000/"]);
    addNotes(relay, "sent", ["log/000000/000000000005 abc"]);
    const s3 = await fakeS3();
    expect(kinds(await startAgain(relay, s3))).toEqual(["full"]);
    expect(notes(relay, "sent")).toContain("log/000000/000000000005 abc");
    outsideOnce(relay);
    await startAgain(relay, s3);
    s3.objects.delete(logNames(s3).at(-1)!);
    await expect(start(relay, s3)).rejects.toThrow("The storage lost objects");
    s3.objects.clear();
    await expect(start(relay, s3)).rejects.toThrow("holds nothing of it");
  });

  it("refuses a copy that a newer server continued in a generation of its own", async () => {
    const { relay, s3 } = await startedBefore();
    s3.objects.set("log/000002/000000000001", Buffer.from("theirs"));
    const before = logNames(s3);
    await expect(start(relay, s3)).rejects.toThrow("continued by a newer server");
    expect(logNames(s3)).toEqual(before);
  });

  it("sends nothing of a database that is a link to another place", async () => {
    const { relay, s3 } = await startedBefore();
    const elsewhere = join(relay.root, "elsewhere.sqlite");
    renameSync(relay.relayPath, elsewhere);
    symlinkSync(elsewhere, relay.relayPath, "file");
    const { length } = s3.requests;
    await expect(start(relay, s3)).rejects.toThrow("continuity is unavailable");
    expect(s3.requests).toHaveLength(length);
  });
});

describe("storage that lost something", () => {
  it("is refused when it is empty, or holds another relay's copy", async () => {
    const { relay, s3 } = await startedBefore();
    await expect(start(deployment(), s3)).rejects.toThrow("another relay");
    await expect(start(relay, await fakeS3())).rejects.toThrow("storage holds nothing of it");
    expect(await startAgain(relay, s3)).toEqual([]);
  });

  it("is refused when it lost its newest objects, and works once they are back", async () => {
    const { relay, s3 } = await startedBefore();
    const started = await start(relay, s3);
    claim(started);
    await started.saved();
    await started.close();
    const newest = logNames(s3).at(-1)!,
      body = s3.objects.get(newest)!;
    s3.objects.delete(newest);
    await expect(start(relay, s3)).rejects.toThrow("The storage lost objects");
    s3.objects.set(newest, body);
    expect(await startAgain(relay, s3)).toEqual([]);
  });

  it("is refused when it was emptied while the relay ran, although its newest object is right", async () => {
    const { relay, s3 } = await startedBefore();
    const started = await start(relay, s3);
    claim(started);
    await started.saved();
    s3.objects.clear();
    claim(started);
    // Nothing notices this while the relay runs.
    await started.saved();
    await started.close();
    expect(logNames(s3)).toHaveLength(1);
    await expect(start(relay, s3)).rejects.toThrow("The storage lost objects");
  });

  it.each(["a commit", "the full copy", "a part of the full copy"])(
    "is refused when it lost %s, but not when something older is gone",
    async (what) => {
      const { relay, s3 } = await startedBefore();
      let started = await start(relay, s3);
      write(started, "PRAGMA user_version = 7");
      await started.saved();
      for (let n = 0; n < 3; n += 1) {
        claim(started);
        await started.saved();
      }
      const objects = await expectComplete(relay, s3);
      await started.close();
      const full = objects.findLast(({ kind }) => kind === "full")!;
      // A later step removes what is before the newest full copy.
      for (const name of logNames(s3).slice(0, full.index - 1)) s3.objects.delete(name);
      for (const { name } of (objects[0] as Extract<typeof full, { kind: "full" }>).parts)
        s3.objects.delete(name);
      started = await start(relay, s3);
      await started.close();
      const lost =
        what === "a commit"
          ? logNames(s3).at(-2)!
          : what === "the full copy"
            ? logNames(s3)[0]!
            : (full as Extract<typeof full, { kind: "full" }>).parts[0]!.name;
      expect(s3.objects.delete(lost)).toBe(true);
      await expect(start(relay, s3)).rejects.toThrow("The storage lost objects");
    },
  );

  it("names no command that doesn't exist, and says where the work is", async () => {
    const source = readFileSync(new URL("./secondCopyStart.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/keep-this-disk|take secondCopy out|recover command/);
    const { relay, s3 } = await startedBefore();
    for (const lose of [() => s3.objects.delete(logNames(s3).at(-1)!), () => s3.objects.clear()]) {
      lose();
      await expect(start(relay, s3)).rejects.toThrow("still there");
    }
  });
});

describe("the setting", () => {
  const refusal =
    "This relay has a second copy, which can hold newer work than a snapshot, so the snapshot was not restored. Nothing was changed. The database and the snapshot are still on this disk. Keep both, and the second copy too.";
  const restore = async (relay: Deployment) => {
    let ran = false;
    await withRelayDeploymentMaintenance(relay.configPath, "restore", async () => {
      ran = true;
    });
    return ran;
  };

  it("refuses to restore a snapshot, also with the setting taken out after use", async () => {
    const never = deployment(false);
    expect(await restore(never)).toBe(true);
    // Turned on, but nothing was sent yet.
    turnOn(never);
    await expect(restore(never)).rejects.toThrow(refusal);
    turnOff(never);
    expect(await restore(never)).toBe(true);

    const { relay } = await startedBefore();
    await expect(restore(relay)).rejects.toThrow(refusal);
    turnOff(relay);
    await expect(restore(relay)).rejects.toThrow(refusal);
    // A snapshot can also be there because the database is gone.
    rmSync(relay.relayPath);
    await expect(restore(relay)).rejects.toThrow(
      "Nothing was changed. Keep the snapshot and the second copy.",
    );
    const { relay: other } = await startedBefore();
    for (const kind of ["backup", "check-backup"] as const)
      await withRelayDeploymentMaintenance(other.configPath, kind, async () => {});
  });

  it("keeps everything else from opening a relay with a second copy", async () => {
    const relay = deployment(),
      s3 = await fakeS3();
    expect(() => openRelayDeployment(relay.configPath)).toThrow("has a second copy");
    const opened = (env: Record<string, string>) =>
      startRelayDeployment(relay.configPath, {}, undefined, env);
    await expect(opened({})).rejects.toThrow("Set DOHC_SECOND_COPY_S3_*");
    const { DOHC_SECOND_COPY_S3_BUCKET: _, ...partly } = environment(s3);
    await expect(opened(partly)).rejects.toThrow("Set DOHC_SECOND_COPY_S3_BUCKET");
    for (const key of ["", "short", `${KEY.toString("base64url")}A`])
      await expect(opened({ ...environment(s3), DOHC_SECOND_COPY_KEY: key })).rejects.toThrow(
        "DOHC_SECOND_COPY_KEY",
      );
    expect(s3.requests).toEqual([]);
    for (const value of [false, "yes", null]) {
      change(relay.configPath, (config) => (config.secondCopy = value));
      await expect(opened(environment(s3))).rejects.toThrow("continuity is unavailable");
    }
  });

  it("changes nothing for a relay without a second copy", async () => {
    const relay = deployment(false),
      s3 = await fakeS3();
    vi.mocked(fs.openSync).mockClear();
    const started = await start(relay, s3);
    claim(started, "one");
    await started.saved();
    const { db } = ownerOf(started);
    expect(db.prepare("PRAGMA wal_autocheckpoint").get()).toEqual({ wal_autocheckpoint: 1_000 });
    expect(vi.mocked(fs.openSync).mock.calls.map(([path]) => path)).not.toContain(relay.relayPath);
    await started.close();
    expect(s3.requests).toEqual([]);
    const record = new DatabaseSync(join(relay.continuityDirectory, "continuity.sqlite"));
    expect(record.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all()).toEqual([
      { name: "continuity" },
    ]);
    record.close();
    expect(existsSync(`${relay.relayPath}-wal`)).toBe(false);
    openRelayDeployment(relay.configPath).storage.close();
  });

  /** How often each file of the relay's own code has this in it. */
  function inSource(pattern: RegExp) {
    const root = fileURLToPath(new URL(".", import.meta.url));
    return readdirSync(root, { recursive: true, encoding: "utf8" })
      .map((name) => name.replaceAll("\\", "/"))
      .filter(
        (name) =>
          name.endsWith(".ts") &&
          !name.startsWith("testing/") &&
          !/\.(test|fixture|test-helper|integration)\.ts$/.test(name),
      )
      .flatMap((name) => {
        const count = readFileSync(join(root, name), "utf8").match(pattern)?.length ?? 0;
        return count ? [`${name}: ${count}`] : [];
      })
      .sort();
  }

  it("lets nothing but the second copy's reader clear SQLite's log directly", () => {
    // Each direct clearing costs a full copy. Use `RelayCommitReader.clear`. The deployment settles an interrupted write
    // at a start, when the log is empty already. The removal of Direct messages ran once.
    expect(inSource(/wal_checkpoint|wal_autocheckpoint\s*[=(]/gi)).toEqual([
      "relayDeployment.ts: 2",
      "secondCopyCommits.ts: 3",
      "storage/directMessageRemoval.ts: 1",
    ]);
  });

  it("lets nothing but the write owner begin a transaction that writes to the relay's database", () => {
    // The second copy looks after each COMMIT of the owner. It would notice another one too late, so use `storage.tx`.
    expect(
      inSource(/"[^"\n]*\b(BEGIN( DEFERRED| IMMEDIATE| EXCLUSIVE)?|SAVEPOINT \w+);?"/g),
    ).toEqual([
      "relayContentSalvage.ts: 1", // Reads a snapshot.
      "relayDeployment.ts: 4", // The continuity record and the lock.
      "relaySnapshot.ts: 1", // The lock.
      "relayUsage.ts: 1", // Reads, on a connection of its own.
      "secondCopyStart.ts: 3", // Its notes, the comparison before the owner exists, and what a full copy reads.
      "storage.ts: 1", // `readTx`, which only reads.
      "storage/notices.ts: 1", // Inside a transaction of the owner.
      "storage/writeOwner.ts: 1",
    ]);
  });
});
