import * as disk from "node:fs/promises";
import { join } from "node:path";
import * as timers from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAutomationRunStore, type StoredRun } from "./automationRunStore";
import { createTestScratch, testStoreFolder } from "./testScratch";

const io = vi.hoisted(() => ({
  rename: vi.fn<typeof disk.rename>(),
  delay: vi.fn<typeof timers.setTimeout>(),
  open: vi.fn<typeof disk.open>(),
  lstat: vi.fn<typeof disk.lstat>(),
}));
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof disk>()),
  rename: io.rename,
  open: io.open,
  lstat: io.lstat,
}));
vi.mock("node:timers/promises", async (original) => ({
  ...(await original<typeof timers>()),
  setTimeout: io.delay,
}));
const actual = await vi.importActual<typeof disk>("node:fs/promises");
const clock = await vi.importActual<typeof timers>("node:timers/promises");

beforeEach(() => {
  io.rename.mockImplementation(actual.rename);
  io.delay.mockImplementation(clock.setTimeout);
  io.open.mockImplementation(actual.open);
  io.lstat.mockImplementation(actual.lstat);
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

async function savedRun(withWake = false) {
  const root = await createTestScratch("dohc-run-store-windows-");
  const store = createAutomationRunStore(testStoreFolder(root));
  const run: StoredRun = {
    durableEffects: 0,
    version: 13,
    claimId: "reader",
    automationId: "collection:Tasks#bump",
    definitionHash: "0123456789abcdef",
    keySeed: "0123456789abcdef",
    startedAtMs: 1,
    finishedAtMs: 1,
    steps: [],
    applied: [],
    created: [],
    replans: [],
    undoRequests: [],
    undoCalls: [],
    undoCovers: [],
    readableFields: null,
    collections: [],
    rules: null,
    superseded: false,
    undo: null,
    undoKept: [],
    settled: false,
    outcome: { state: "done" },
  };
  if (withWake) {
    run.steps = [
      {
        ordinal: 0,
        effects: [
          {
            kind: "set",
            target: { recordId: "a", collectionPath: "Tasks", path: "Tasks/a.md" },
            fields: [],
          },
        ],
      },
    ];
    run.applied = [{ ordinal: 0, writes: [{ kind: "notice", noticeId: "wake", name: "Ice" }] }];
  }
  await store.save(run);
  const runs = join(root, ".dohc", "local", "automations", "runs");
  const folder = join(runs, (await actual.readdir(runs))[0]!);
  const path = join(
    folder,
    (await actual.readdir(folder)).find((name) => name.endsWith(".json"))!,
  );
  io.rename.mockClear();
  const progressPath = path;
  return { root, store, run, folder, path, progressPath };
}

describe.skipIf(process.platform !== "win32")("Windows run-store replacement", () => {
  it("saves state after an open snapshot reader releases the destination", async () => {
    const { store, run, path, folder } = await savedRun();
    const destination = path;
    const saved = await actual.readFile(destination, "utf8");
    const reader = await actual.open(destination, "r");
    const before = await reader.readFile("utf8");
    const conflicts: string[] = [];
    io.rename.mockImplementation(async (from, to) => {
      try {
        await actual.rename(from, to);
      } catch (error) {
        conflicts.push((error as NodeJS.ErrnoException).code!);
        await reader.close();
        throw error;
      }
    });
    try {
      await expect(store.updateState(run, { settled: true })).resolves.toBeUndefined();
      expect(conflicts).toEqual(["EPERM"]);
      expect(before).toBe(saved);
      expect(await store.runsOf(run.automationId, run.claimId)).toEqual({
        runs: [{ ...run, settled: true }],
        unreadable: false,
      });
      expect((await actual.readdir(folder)).some((name) => name.includes(".tmp-"))).toBe(false);
    } finally {
      await reader.close();
    }
  });

  it("retries an append open after EPERM", async () => {
    const { store, run, progressPath } = await savedRun();
    const error = Object.assign(new Error("reader refuses writes"), { code: "EPERM" });
    let attempts = 0;
    io.open.mockImplementation(async (path, flags, mode) => {
      if (path === progressPath && flags === "a" && attempts++ === 0) throw error;
      return actual.open(path, flags, mode);
    });
    io.delay.mockResolvedValue(undefined);
    const step = { ordinal: 0, effects: [] };
    await store.appendStep(run, step);
    expect(attempts).toBe(2);
    expect(io.delay).toHaveBeenCalledTimes(1);
    expect(await store.runsOf(run.automationId, run.claimId)).toEqual({
      runs: [{ ...run, steps: [step] }],
      unreadable: false,
    });
  });
});

describe("single-file run saves", () => {
  it.each(["write", "rename"])("reopens a consistent run after failure at %s", async (point) => {
    const { root, store, run, path, folder } = await savedRun();
    const error = Object.assign(new Error(point), { code: "EIO" });
    io.open.mockImplementation(async (file, flags, mode) => {
      const handle = await actual.open(file, flags, mode);
      if (String(file).includes(".tmp-") && point === "write")
        handle.writeFile = async () => {
          throw error;
        };
      return handle;
    });
    if (point === "rename") io.rename.mockRejectedValue(error);
    const next = { ...run, settled: true, steps: [{ ordinal: 0, effects: [] }] };
    await expect(store.save(next)).rejects.toBe(error);
    expect(
      await createAutomationRunStore(testStoreFolder(root)).runsOf(run.automationId, run.claimId),
    ).toEqual({ runs: [run], unreadable: false });
    expect((await actual.readdir(folder)).some((file) => file.includes(".tmp-"))).toBe(false);
    expect(await actual.readFile(path, "utf8")).toContain('"settled":false');
  });

  it.each(
    ["win32", "linux"].flatMap((platform) =>
      ["state", "wake", "end"].map((operation) => ({ platform, operation })),
    ),
  )(
    "orders appends around a $operation rewrite across stores on $platform",
    async ({ platform, operation }) => {
      const { root, store, run, path, folder } = await savedRun(true);
      if (operation === "end") {
        run.finishedAtMs = null;
        run.outcome = null;
        await store.save(run);
      }
      vi.stubGlobal("process", { ...process, platform });
      const writer = createAutomationRunStore(testStoreFolder(root));
      const before = { ordinal: 1, effects: [] };
      await writer.appendStep(run, before);
      const staged = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      io.open.mockImplementation(async (file, flags, mode) => {
        // Node cannot open directories on Windows. Emulate only POSIX fsync.
        if (flags === "r" && (await actual.lstat(file)).isDirectory()) {
          const handle = await actual.open(path, "r");
          handle.sync = async () => undefined;
          return handle;
        }
        const handle = await actual.open(file, flags, mode);
        if (String(file).startsWith(`${path}.tmp-`)) {
          const sync = handle.sync.bind(handle);
          handle.sync = async () => {
            await sync();
            staged.resolve();
            await release.promise;
          };
        }
        return handle;
      });
      const rewrite =
        operation === "state"
          ? store.updateState(run, { settled: true })
          : operation === "wake"
            ? store.supersedeWake(run.automationId, run.claimId, run.keySeed, "wake", "later")
            : store.expire(1000, async () => "settled", null);
      await staged.promise;
      io.open.mockClear();
      const entered = Promise.withResolvers<void>();
      io.lstat.mockImplementation((async (file, options) => {
        const stats = await actual.lstat(file, options);
        if (file === folder) entered.resolve();
        return stats;
      }) as typeof disk.lstat);
      const after = { ordinal: 2, effects: [] };
      const append = writer.appendStep(run, after);
      try {
        await entered.promise;
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(io.open.mock.calls.some(([, flags]) => flags === "a")).toBe(false);
      } finally {
        release.resolve();
        await Promise.all([rewrite, append]);
      }
      const expected = { ...run, steps: [...run.steps, before, after] };
      if (operation === "state") expected.settled = true;
      if (operation === "end") expected.finishedAtMs = 1000;
      if (operation === "wake")
        expected.applied = [
          {
            ordinal: 0,
            writes: [
              {
                kind: "notice",
                noticeId: "wake",
                name: "Ice; agent wake superseded by a later run",
                supersededBy: "later",
              },
            ],
          },
        ];
      expect(
        await createAutomationRunStore(testStoreFolder(root)).runsOf(run.automationId, run.claimId),
      ).toEqual({ runs: [expected], unreadable: false });
    },
  );

  it("ignores crash-left staging files and removes them even before a run's first publication", async () => {
    const { root, store, run, path, folder } = await savedRun();
    const text = await actual.readFile(path, "utf8");
    const leftovers = ["", "{", text.slice(0, text.indexOf("\n") + 1), text];
    for (let i = 0; i < leftovers.length; i += 1)
      await actual.writeFile(`${path}.tmp-999-${i}`, leftovers[i]!);
    expect(
      await createAutomationRunStore(testStoreFolder(root)).runsOf(run.automationId, run.claimId),
    ).toEqual({ runs: [run], unreadable: false });
    await actual.rm(path);
    const reopened = createAutomationRunStore(testStoreFolder(root));
    expect(await reopened.runsOf(run.automationId, run.claimId)).toEqual({
      runs: [],
      unreadable: false,
    });
    await reopened.expire(1000, async () => "gone", null);
    await expect(actual.readdir(folder)).rejects.toMatchObject({ code: "ENOENT" });
    await store.save(run);
    await actual.writeFile(`${path}.tmp-999-published`, text);
    await createAutomationRunStore(testStoreFolder(root)).expire(
      30 * 24 * 60 * 60 * 1000 + 1000,
      async () => "gone",
      null,
    );
    await expect(actual.readdir(folder)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
