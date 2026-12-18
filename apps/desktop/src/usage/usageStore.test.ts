import * as fs from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  localUsageDay,
  UsageSnapshot,
  type UsageBuildPair,
  type UsageSnapshot as Snapshot,
} from "@dohc/workspace-contracts/usage";
import {
  createUsageStore,
  usageAsideName,
  USAGE_SNAPSHOT_NAME,
  type UsageFileSystem,
} from "./usageStore";

vi.mock("node:fs/promises", async (importOriginal) => ({ ...(await importOriginal<typeof fs>()) }));

const pair = { capabilityId: "version.merge", door: "renderer" } as const;
const mapping: UsageBuildPair[] = [{ ...pair, status: "covered" }];
const stores: ReturnType<typeof createUsageStore>[] = [];
const today = () => localUsageDay(new Date());
const query = () => ({ from: today(), through: today(), pairs: [pair] });
function seed(enabled = true): Snapshot {
  return {
    version: 1,
    enabled,
    cleanExit: true,
    days: [{ day: today(), appVersions: ["0.1.0"], complete: enabled }],
    counts: [],
    coverage: [{ appVersion: "0.1.0", pairs: mapping }],
  };
}
function memoryStore(initial: unknown = seed(), buildMapping = mapping) {
  const path = join("isolated-state", USAGE_SNAPSHOT_NAME);
  const disk = new Map<string, string>(initial ? [[path, JSON.stringify(initial)]] : []);
  let crash: ((operation: string, path: string) => boolean) | undefined;
  let dead = false;
  const alive = (operation: string, path: string) => {
    if (dead || crash?.(operation, path)) {
      dead = true;
      throw new Error("dohc stopped");
    }
  };
  const missing = () => Object.assign(new Error("missing"), { code: "ENOENT" });
  // Names whose contents were written but never synced. A power cut empties them.
  const unsynced = new Set<string>();
  const operations: string[] = [];
  const io = {
    readFile: vi.fn(async (path: string) => {
      alive("readFile", path);
      const text = disk.get(path);
      if (text === undefined) throw missing();
      return text;
    }),
    readdir: vi.fn(async (directory: string) =>
      [...disk.keys()].filter((file) => dirname(file) === directory).map((file) => basename(file)),
    ),
    copyFile: vi.fn(async (from: string, to: string) => {
      alive("copyFile", from);
      if (!disk.has(from)) throw missing();
      disk.set(to, disk.get(from)!);
      unsynced.add(to);
    }),
    mkdir: vi.fn(async () => {}),
    writeFile: vi.fn(async (path: string, data: string) => {
      alive("writeFile", path);
      operations.push("write");
      disk.set(path, data);
      unsynced.add(path);
    }),
    rename: vi.fn(async (from: string, to: string) => {
      operations.push("rename");
      alive("rename", from);
      if (!disk.has(from)) throw missing();
      disk.set(to, disk.get(from)!);
      disk.delete(from);
      if (unsynced.delete(from)) unsynced.add(to);
      else unsynced.delete(to);
    }),
    link: vi.fn(async (from: string, to: string) => {
      alive("link", from);
      if (!disk.has(from)) throw missing();
      if (disk.has(to)) throw Object.assign(new Error("exists"), { code: "EEXIST" });
      disk.set(to, disk.get(from)!);
      if (unsynced.has(from)) unsynced.add(to);
    }),
    unlink: vi.fn(async (path: string) => {
      alive("unlink", path);
      if (!disk.delete(path)) throw missing();
      unsynced.delete(path);
    }),
    rm: vi.fn(async (path: string) => {
      alive("rm", path);
      disk.delete(path);
      unsynced.delete(path);
    }),
    sync: vi.fn(async (path: string) => {
      alive("sync", path);
      operations.push("sync temp");
      unsynced.delete(path);
    }),
    syncDirectory: vi.fn(async (directory: string) => {
      alive("syncDirectory", directory);
      operations.push("sync directory");
    }),
  } satisfies UsageFileSystem;
  const stateDir = vi.fn(() => "isolated-state");
  const onWriteFailure = vi.fn();
  const onStop = vi.fn();
  const store = createUsageStore({
    stateDir,
    appVersion: "0.1.0",
    coverage: buildMapping,
    io,
    onWriteFailure,
    onStop,
  });
  stores.push(store);
  const restart = (appVersion = "0.1.0", coverage = buildMapping) => {
    if (dead) {
      // A stopped process never closes its store.
      stores.splice(stores.indexOf(store), 1);
      dead = false;
    }
    crash = undefined;
    const next = createUsageStore({ stateDir, appVersion, coverage, io });
    stores.push(next);
    return next;
  };
  const crashOn = (match: (operation: string, path: string) => boolean) => {
    crash = match;
  };
  const powerCut = () => {
    dead = true;
    for (const file of unsynced) disk.set(file, "");
    unsynced.clear();
  };
  return {
    store,
    io,
    disk,
    path,
    stateDir,
    onWriteFailure,
    onStop,
    restart,
    crashOn,
    powerCut,
    operations,
    saved: () => UsageSnapshot.parse(JSON.parse(disk.get(path)!)),
  };
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 9, 7, 12));
});
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  vi.useRealTimers();
});

describe("local usage store", () => {
  it("keeps the old record when file sync fails", async () => {
    const { store, io, disk, path, operations, onWriteFailure } = memoryStore();
    await store.load();
    const previous = disk.get(path);
    operations.length = 0;
    store.recordSuccess(pair);
    const failure = new Error("file sync failed");
    io.sync.mockRejectedValueOnce(failure);
    await expect(store.flush()).rejects.toBe(failure);
    expect(disk.get(path)).toBe(previous);
    expect(operations).toEqual(["write"]);
    expect(onWriteFailure).toHaveBeenCalledOnce();
    await store.flush();
    expect(JSON.parse(disk.get(path)!).counts[0].count).toBe(1);
  });

  it("keeps the old record readable after a power cut before rename", async () => {
    const initial = seed();
    initial.counts.push({ ...pair, day: today(), count: 7 });
    const { store, crashOn, powerCut, restart } = memoryStore(initial);
    await store.load();
    store.recordSuccess(pair);
    crashOn((operation) => operation === "rename");
    await expect(store.flush()).rejects.toThrow("dohc stopped");
    powerCut();
    expect((await restart().read()).counts).toEqual(initial.counts);
  });

  it("rejects payloads and background ids, isolates snapshots, and keeps a measured zero", async () => {
    const { store } = memoryStore();
    await store.load();
    expect((await store.query(query()))[0]!.total).toBe(0);
    for (const input of [
      { ...pair, content: "private" },
      { capabilityId: "version.list", door: "renderer" },
      { ...pair, door: "network" },
      { ...pair, count: 99 },
    ])
      expect(store.recordSuccess(input)).toBe(false);
    expect(store.recordSuccess(pair)).toBe(true);
    const snapshot = await store.read();
    snapshot.counts[0]!.count = 100;
    snapshot.coverage[0]!.pairs[0]!.status = "uncovered";
    expect((await store.query(query()))[0]!.total).toBe(1);
  });
  const steps = Array.from({ length: 22 }, (_, index) => index + 1);
  it.each(steps)(
    "never turns recording on after dohc stops at file change %i of a Start",
    async (step) => {
      const { store, disk, path, restart, crashOn } = memoryStore();
      disk.set(path, "not JSON");
      await store.load();
      let changes = 0;
      crashOn((operation) => operation !== "readFile" && ++changes === step);
      // A Start that finished shuts down as usual; one that stopped never closes.
      if (
        await store.startNewRecord().then(
          () => true,
          () => false,
        )
      )
        await store.close().catch(() => {});
      const next = restart();
      const read = await next.read().catch((error: { code?: string }) => error.code);
      expect(read === "INVALID_USAGE_RECORD" || (typeof read === "object" && !read.enabled)).toBe(
        true,
      );
      expect(next.recordSuccess(pair)).toBe(false);
      expect([...disk.values()]).toContain("not JSON");
    },
  );
  it("keeps a file another program puts at the record's name during a Restore", async () => {
    const { store, io, disk, path } = memoryStore();
    const older = join("isolated-state", usageAsideName(1));
    disk.set(older, "older");
    await store.load();
    await store.flush();
    const active = disk.get(path);
    // The file appears after the active record moves aside, before the restored one moves in.
    const appear = (from: string) => {
      if (from === `${path}.incoming`) disk.set(path, "someone else's");
    };
    const link = io.link.getMockImplementation()!;
    io.link.mockImplementation(async (from, to) => {
      appear(from);
      return link(from, to);
    });
    const rename = io.rename.getMockImplementation()!;
    io.rename.mockImplementation(async (from, to) => {
      appear(from);
      return rename(from, to);
    });
    await expect(store.restoreSetAside()).rejects.toThrow();
    expect(disk.get(path)).toBe("someone else's");
    expect(disk.get(join("isolated-state", usageAsideName(2)))).toBe(active);
    expect(disk.get(older)).toBe("older");
    expect(store.recordSuccess(pair)).toBe(false);
  });
});
