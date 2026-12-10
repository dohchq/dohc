import * as fs from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  localUsageDay,
  UsageSnapshot,
  type UsageBuildPair,
  type UsageSnapshot as Snapshot,
} from "@dohc/workspace-contracts/usage";
import { deferred } from "../testing/deferred";
import { createTestScratch } from "../workspaces/testTemp";
import {
  createUsageStore,
  usageAsideName,
  USAGE_SNAPSHOT_NAME,
  USAGE_WRITE_INTERVAL_MS,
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

  it.each(["linux", "darwin", "win32"] as const)(
    "saves in durable order on %s",
    async (platform) => {
      vi.useRealTimers();
      const directory = await createTestScratch("usage-sync-order-");
      const path = join(directory, USAGE_SNAPSHOT_NAME);
      await fs.writeFile(path, JSON.stringify(seed()));
      const operations: string[] = [];
      const originalOpen = fs.open;
      const originalRename = fs.rename;
      const originalWrite = fs.writeFile;
      const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
      Object.defineProperty(process, "platform", { ...descriptor, value: platform });
      const open = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
        const handle = await originalOpen(...args);
        const kind = args[1] === "r+" ? "temp" : "directory";
        operations.push("open " + kind + (kind === "temp" ? " for sync" : ""));
        const sync = handle.sync.bind(handle);
        const close = handle.close.bind(handle);
        vi.spyOn(handle, "sync").mockImplementation(async () => {
          operations.push("sync " + kind);
          if (kind === "temp" || descriptor.value !== "win32") await sync();
        });
        vi.spyOn(handle, "close").mockImplementation(async () => {
          operations.push("close " + kind + (kind === "temp" ? " for sync" : ""));
          await close();
        });
        return handle;
      });
      const write = vi.spyOn(fs, "writeFile").mockImplementation(async (file, data, options) => {
        if (file !== path + ".tmp") return originalWrite(file, data, options);
        // writeFile closes its handle; the existing sync helper reopens it.
        const handle = await originalOpen(file, "w", 0o600);
        operations.push("open temp");
        try {
          operations.push("write");
          await handle.writeFile(data);
        } finally {
          operations.push("close temp");
          await handle.close();
        }
      });
      const rename = vi.spyOn(fs, "rename").mockImplementation(async (...args) => {
        operations.push("rename");
        await originalRename(...args);
      });
      const store = createUsageStore({
        stateDir: () => directory,
        appVersion: "0.1.0",
        coverage: mapping,
      });
      try {
        await store.load();
        operations.length = 0;
        store.recordSuccess(pair);
        await store.flush();
        expect(operations).toEqual([
          "open temp",
          "write",
          "close temp",
          "open temp for sync",
          "sync temp",
          "close temp for sync",
          "rename",
          ...(platform === "win32" ? [] : ["open directory", "sync directory", "close directory"]),
        ]);
        expect(write).toHaveBeenLastCalledWith(path + ".tmp", expect.any(String), { mode: 0o600 });
      } finally {
        try {
          await store.close();
        } finally {
          open.mockRestore();
          write.mockRestore();
          rename.mockRestore();
          Object.defineProperty(process, "platform", descriptor);
        }
      }
    },
  );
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
  it("batches changed counts every 30 seconds, stays idle, and flushes once on exit", async () => {
    const { store, io, saved } = memoryStore();
    await store.load();
    io.writeFile.mockClear();
    for (let i = 0; i < 1_000; i++) store.recordSuccess(pair);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(io.writeFile).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(saved().counts[0]!.count).toBe(1_000);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(io.writeFile).toHaveBeenCalledTimes(1);
    store.recordSuccess(pair);
    const close = store.close();
    expect(store.close()).toBe(close);
    await close;
    expect(saved()).toMatchObject({ cleanExit: true, counts: [{ count: 1_001 }] });
    expect(io.writeFile).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("marks the last saved day and today incomplete after a crash across midnight", async () => {
    const initial = seed();
    initial.cleanExit = false;
    initial.days[0]!.day = "2026-10-06";
    const { store } = memoryStore(initial);
    await store.load();
    expect((await store.read()).days.map((day) => [day.day, day.complete])).toEqual([
      ["2026-10-06", false],
      ["2026-10-07", false],
    ]);
  });

  it("keeps Off counts through restart, and Clear removes snapshots but keeps Off", async () => {
    const { store, restart, saved, disk, path } = memoryStore();
    await store.load();
    store.recordSuccess(pair);
    const off = store.setEnabled(false);
    expect(store.recordSuccess(pair)).toBe(false);
    await off;
    await store.close();
    const next = restart();
    await next.load();
    expect(next.recordSuccess(pair)).toBe(false);
    expect((await next.read()).counts[0]!.count).toBe(1);
    disk.set(path + ".tmp", "interrupted snapshot");
    await next.clear();
    expect(saved()).toMatchObject({ enabled: false, counts: [] });
    expect(disk.has(path + ".tmp")).toBe(false);
    await next.setEnabled(true);
    next.recordSuccess(pair);
    expect((await next.query(query()))[0]!.total).toBeNull();
  });
  it("orders Off and Clear behind a pending write without resurrecting cleared counts", async () => {
    const { store, io, saved, disk, path } = memoryStore();
    await store.load();
    store.recordSuccess(pair);
    const entered = deferred();
    const release = deferred();
    const rename = io.rename.getMockImplementation()!;
    io.rename.mockImplementationOnce(async (from, to) => {
      entered.resolve();
      await release.promise;
      await rename(from, to);
    });
    const flush = store.flush();
    await entered.promise;
    const off = store.setEnabled(false);
    const clear = store.clear();
    expect(store.recordSuccess(pair)).toBe(false);
    release.resolve();
    await Promise.all([flush, off, clear]);
    expect(saved()).toMatchObject({ enabled: false, counts: [] });
    expect(disk.has(path + ".tmp")).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(saved().counts).toEqual([]);
  });

  it("refuses to set aside or restore over a record it cannot open", async () => {
    const { store, io, disk } = memoryStore();
    disk.set(join("isolated-state", usageAsideName(1)), "older");
    const readError = Object.assign(new Error("denied"), { code: "EACCES" });
    io.readFile.mockRejectedValue(readError);
    await store.load();
    await expect(store.startNewRecord()).rejects.toBe(readError);
    await expect(store.restoreSetAside()).rejects.toBe(readError);
    expect(io.rename).not.toHaveBeenCalled();
    expect(io.writeFile).not.toHaveBeenCalled();
  });
  it("sets an undecodable record aside and starts one that counts only after the person turns it on", async () => {
    const { store, disk, path, saved, restart } = memoryStore();
    disk.set(path, "not JSON");
    await store.load();
    expect(await store.newestAside()).toBeNull();
    await store.startNewRecord();
    expect(disk.get(join("isolated-state", usageAsideName(1)))).toBe("not JSON");
    expect(await store.newestAside()).toBe(usageAsideName(1));
    expect(saved()).toMatchObject({ enabled: false, counts: [] });
    expect(store.recordSuccess(pair)).toBe(false);
    await store.close();
    const next = restart();
    expect((await next.read()).enabled).toBe(false);
    await next.setEnabled(true);
    expect(next.recordSuccess(pair)).toBe(true);
    await next.flush();
    expect(saved()).toMatchObject({ enabled: true, counts: [{ count: 1 }] });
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
  it.each(steps)(
    "keeps both records after dohc stops at file change %i of a Restore",
    async (step) => {
      const older = seed(false);
      older.counts.push({ ...pair, day: today(), count: 7 });
      const { store, disk, restart, crashOn } = memoryStore();
      disk.set(join("isolated-state", usageAsideName(1)), JSON.stringify(older));
      await store.load();
      for (let i = 0; i < 3; i++) store.recordSuccess(pair);
      await store.flush();
      let changes = 0;
      crashOn((operation) => operation !== "readFile" && ++changes === step);
      if (
        await store.restoreSetAside().then(
          () => true,
          () => false,
        )
      )
        await store.close().catch(() => {});
      const next = restart();
      const active = (await next.read()).counts.map((row) => row.count);
      expect([[3], [7]]).toContainEqual(active);
      const kept = [...disk.entries()]
        .filter(([file]) => !file.endsWith(".tmp"))
        .flatMap(([, text]) => {
          try {
            return [
              UsageSnapshot.parse(JSON.parse(text))
                .counts.map((row) => row.count)
                .join(),
            ];
          } catch {
            return [];
          }
        });
      expect(kept).toEqual(expect.arrayContaining(["3", "7"]));
    },
  );
  it("reads the file again when Privacy reads, and never writes over a replaced file", async () => {
    const { store, disk, path } = memoryStore();
    await store.load();
    expect((await store.read()).enabled).toBe(true);
    disk.set(path, "not JSON");
    await expect(store.read()).rejects.toMatchObject({ code: "INVALID_USAGE_RECORD" });
    const replacement = JSON.stringify(seed(false));
    disk.set(path, replacement);
    expect((await store.read()).enabled).toBe(false);
    await store.setEnabled(true);
    expect(store.recordSuccess(pair)).toBe(true);
    disk.set(path, replacement);
    await vi.advanceTimersByTimeAsync(USAGE_WRITE_INTERVAL_MS);
    expect(disk.get(path)).toBe(replacement);
    expect(store.recordSuccess(pair)).toBe(false);
    expect((await store.read()).enabled).toBe(false);
  });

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

  it("writes, restarts and clears independently in real state directories", async () => {
    vi.useRealTimers();
    const firstDir = await createTestScratch("usage-first-");
    const secondDir = await createTestScratch("usage-second-");
    const make = (directory: string) => {
      const store = createUsageStore({ stateDir: () => directory, appVersion: "0.1.0" });
      stores.push(store);
      return store;
    };
    const first = make(firstDir);
    const second = make(secondDir);
    await Promise.all([first.load(), second.load()]);
    first.recordSuccess(pair);
    await Promise.all([first.close(), second.close()]);
    const restart = make(firstDir);
    expect((await restart.read()).counts[0]!.count).toBe(1);
    expect(
      JSON.parse(await fs.readFile(join(secondDir, USAGE_SNAPSHOT_NAME), "utf8")).counts,
    ).toEqual([]);
    await fs.writeFile(join(firstDir, USAGE_SNAPSHOT_NAME) + ".tmp", "interrupted");
    await restart.clear();
    await restart.close();
    await expect(fs.stat(join(firstDir, USAGE_SNAPSHOT_NAME) + ".tmp")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});
