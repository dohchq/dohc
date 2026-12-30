import { spawn } from "node:child_process";
import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  KeptOfflineWriteSchema,
  MAX_OFFLINE_WRITES_BYTES,
  MAX_OFFLINE_WRITES_PER_TABLE,
  OfflineCollectionWritesDelta,
  type PersistedOfflineWrite,
} from "../ipc/offlineCollectionWritesContract";
import { createTestScratch } from "./testTemp";

// Main's memory of each change lasts one run of dohc, so every "restart" here loads the module again.
type Store = typeof import("./offlineCollectionWrites");
let main: Store;
const restart = async () => {
  vi.resetModules();
  main = await import("./offlineCollectionWrites");
};

const field = {
  fieldId: "name",
  name: "Name",
  type: "text" as const,
  required: true,
  unique: false,
};
const keyOf = (id: number) => `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`;
const write = (order: number, value = "Alicia"): PersistedOfflineWrite => ({
  order,
  key: keyOf(order),
  kind: "edit",
  record: { id: 1, key: "1" },
  name: "Alice",
  operationId: "edit",
  values: { name: { value, under: field } },
  baseVersion: 2,
  label: "Saved the edit",
  undo: false,
});
const sent = (id: number, value = "Alicia"): PersistedOfflineWrite => ({
  ...write(id, value),
  uncertain: true,
  sentRequest: {
    workspaceId: "w",
    datasetId: "d",
    revision: 1,
    revisionSha256: "sha",
    operationId: "edit",
    input: { name: value },
    idempotencyKey: keyOf(id),
  },
});
const put = (...writes: PersistedOfflineWrite[]) => ({
  put: writes,
  remove: [],
});
const remove = (...ids: number[]) => ({ put: [], remove: ids.map(keyOf) });
/** The file an earlier dohc wrote. */
const oldFile = (tables: Record<string, { hostEpoch: string | null; ids: number[] }>) =>
  JSON.stringify({
    version: 1,
    binding: "owner",
    tables: Object.fromEntries(
      Object.entries(tables).map(([tableId, { hostEpoch, ids }]) => [
        tableId,
        {
          hostEpoch,
          writes: ids.map((id) => {
            const { order: _, ...old } = write(id);
            return old;
          }),
        },
      ]),
    ),
  });

let dir = "";
const signal = new AbortController().signal;
const NEW = "list-changes.json",
  OLD = "offline-writes.json";

type Options = Parameters<Store["createOfflineCollectionWriteStore"]>[0];
const open = (options: Partial<Options> = {}) =>
  main.createOfflineCollectionWriteStore({
    directory: dir,
    binding: "owner",
    hostEpoch: () => "epoch-a",
    authorize: (given) => given?.throwIfAborted(),
    ...options,
  });
const ids = async (store = open(), table = "t") =>
  (await store.read(table, signal)).map((entry) => entry.order);

beforeEach(async () => {
  await restart();
  dir = await createTestScratch("dohc-list-changes-");
});

describe("the list changes kept on this computer", () => {
  it("come back after a restart, each with its epoch, and go when removed", async () => {
    await open().save("t", put(write(1), sent(2)));
    expect(await open().read("t", signal)).toEqual([
      { ...write(1), hostEpoch: "epoch-a" },
      { ...sent(2), hostEpoch: "epoch-a" },
    ]);
    await restart();
    expect(await ids()).toEqual([1, 2]);
    await open().save("t", remove(1, 2));
    await restart();
    expect(await ids()).toEqual([]);
    expect(await readdir(dir)).toEqual([]);
  });

  it("don't come back once another window discarded them", async () => {
    const store = open();
    await store.save("t", put(write(1)));
    main.letGoOf([keyOf(1)]);
    await store.save("t", remove(1));
    expect(await store.save("t", put(sent(1)))).toEqual({
      notKept: [],
      gone: [keyOf(1)],
    });
    expect(await ids()).toEqual([]);
  });

  it("don't come back when a save that arrived before the removal ends after it", async () => {
    const early = put(write(1)),
      arrival = main.listChangeArrived();
    const store = open();
    main.letGoOf([keyOf(1)]);
    await store.save("t", remove(1));
    expect(await store.save("t", early, { arrival })).toEqual({ notKept: [], gone: [keyOf(1)] });
    expect(await ids()).toEqual([]);
  });

  it("say which are gone without the disk, once a window let go of them", async () => {
    const store = open({
      authorize: () => {
        throw new Error("disk hangs");
      },
    });
    main.letGoOf([keyOf(1)]);
    expect(store.check([keyOf(1)], "epoch-a")).toEqual({ gone: [keyOf(1)], otherEpoch: [] });
  });

  it("are neither sent nor kept once main remembers too many to know one it let go of", async () => {
    const store = open();
    await store.save("t", put(write(1), write(2)));
    const known = Array.from({ length: main.MAX_LET_GO }, (_, at) => `${at}`);
    main.letGoOf(known.slice(1));
    expect(main.wasLetGo(keyOf(1))).toBe(false);
    main.letGoOf(["0"]);
    const full = `at most ${main.MAX_LET_GO} finished list changes until it closes, and it has ${main.MAX_LET_GO}`;
    expect(() => main.letGoOf([keyOf(1)])).toThrow(full);
    expect(() => main.wasLetGo(keyOf(1))).toThrow(full);
    const { NothingSent } = await import("../ipc/changeAccount");
    expect(() => main.wasLetGo(keyOf(1))).toThrow(NothingSent);
    main.letGoOf(["0"]);
    expect(main.wasLetGo("0")).toBe(true);
    const { notKept, gone } = await store.save("t", put(sent(1)));
    expect([notKept[0]!.reason, gone]).toEqual([expect.stringContaining(full), []]);
    await store.save("t", remove(1));
    expect(await ids()).toEqual([2]);
  });

  it("are written again whole when the file is damaged while dohc runs", async () => {
    const store = open();
    await store.save("t", put(write(1)));
    await writeFile(join(dir, NEW), "damaged");
    await store.save("t", put(write(2)));
    await restart();
    expect(await ids()).toEqual([1, 2]);
  });

  it("wait for the closed copy's last save when the copy reopens", async () => {
    const closing = open();
    const last = closing.save("t", put(write(1, "x".repeat(100_000))));
    const reopened = open();
    expect(await ids(reopened)).toEqual([1]);
    await last;
  });

  it("keep the order the person made them in, whatever order they were saved in", async () => {
    await open().save("t", put(write(5)));
    await open().save("t", put(write(3), write(9)));
    expect(await ids()).toEqual([3, 5, 9]);
  });

  it("join the saves that wait into few writes, and answer each", async () => {
    let writes = 0;
    const store = open({ authorize: () => void writes++ });
    const answers = await Promise.all(
      Array.from({ length: 100 }, (_, at) => store.save("t", put(write(at + 1)))),
    );
    expect(answers).toHaveLength(100);
    expect(answers.every(({ notKept }) => notKept.length === 0)).toBe(true);
    // Each write of the file asks twice: before it starts, and before it replaces the file.
    expect(writes).toBeLessThanOrEqual(4);
    expect((await ids()).length).toBe(100);
  });
});

describe("offline Undo", () => {
  const queued = {
    ...write(2),
    record: { id: "B19", key: "B19" },
    name: "Blue mug",
    values: { pickup: { value: "Mon AM", under: { ...field, fieldId: "pickup", name: "Pickup" } } },
    undo: true,
    undoOf: keyOf(40),
    undoRevisionSha256: "a".repeat(64),
  };
  const request = {
    ...sent(2).sentRequest!,
    input: { id: "B19", expectedVersion: 2, values: { pickup: "Mon AM" } },
    undoOf: queued.undoOf,
    revisionSha256: queued.undoRevisionSha256,
  };
  const pending = { ...queued, sent: 2, uncertain: true as const, sentRequest: request };
  const version = async () => JSON.parse(await readFile(join(dir, NEW), "utf8")).version;

  it("keeps the original edit and exact retry across restarts, using v3 only while needed", async () => {
    await open().save("t", OfflineCollectionWritesDelta.parse(put(queued, write(1))));
    await restart();
    const later = open({ hostEpoch: () => "epoch-b" });
    expect(await later.read("t", signal)).toStrictEqual([
      { ...write(1), hostEpoch: "epoch-a" },
      { ...queued, hostEpoch: "epoch-a" },
    ]);
    expect(await version()).toBe(3);
    await later.save("t", OfflineCollectionWritesDelta.parse(put(pending)));
    await later.save("other", put(write(3)));
    await restart();
    expect(await version()).toBe(3);
    expect(await open().read("t", signal)).toStrictEqual([
      { ...write(1), hostEpoch: "epoch-a" },
      { ...pending, hostEpoch: "epoch-a" },
    ]);
    await open().save("t", remove(2), { removeOnly: true });
    await restart();
    expect(await version()).toBe(2);
    expect(await ids()).toEqual([1]);
    expect(await ids(open(), "other")).toEqual([3]);
  });

  it("rejects partial or mismatched Undo details both from a window and on disk", () => {
    for (const entry of [
      { ...queued, undo: false },
      { ...queued, kind: "create" },
      { ...queued, record: null },
      { ...queued, undoOf: queued.key },
      { ...queued, undoOf: "bad" },
      { ...queued, undoOf: undefined },
      { ...queued, undoRevisionSha256: undefined },
      { ...queued, undoRevisionSha256: "bad" },
      { ...write(2), sentRequest: request },
      { ...pending, sentRequest: { ...request, idempotencyKey: keyOf(9) } },
      { ...pending, sentRequest: { ...request, undoOf: undefined } },
      { ...pending, sentRequest: { ...request, undoOf: keyOf(9) } },
      { ...pending, sentRequest: { ...request, revisionSha256: "b".repeat(64) } },
    ]) {
      expect(OfflineCollectionWritesDelta.safeParse({ put: [entry], remove: [] }).success).toBe(
        false,
      );
      expect(KeptOfflineWriteSchema.safeParse({ ...entry, hostEpoch: null }).success).toBe(false);
    }
  });

  it("preserves legacy Undo with and without a sent request alongside ordinary changes in v1 and v2", async () => {
    const entries = [{ ...write(1), undo: true }, write(2), { ...sent(3), undo: true }];
    const writes = entries.map(({ order: _, ...entry }) => entry);
    const hostEpoch = "epoch-old";
    await writeFile(
      join(dir, OLD),
      JSON.stringify({
        version: 1,
        binding: "owner",
        tables: { t: { hostEpoch, writes } },
      }),
    );
    const expected = entries.map((entry) => ({ ...entry, hostEpoch }));
    expect(await open().read("t", signal)).toStrictEqual(expected);
    expect(await version()).toBe(2);
    await restart();
    expect(await open().read("t", signal)).toStrictEqual(expected);
    await open().save("other", put({ ...queued, key: keyOf(4) }));
    await restart();
    expect(await version()).toBe(3);
    expect(await open().read("t", signal)).toStrictEqual(expected);
  });
});

describe("the limits", () => {
  it("keep what fits and name each change that doesn't, with the limit and the count", async () => {
    const store = open();
    const all = Array.from({ length: MAX_OFFLINE_WRITES_PER_TABLE }, (_, at) => write(at + 1));
    await store.save("t", put(...all));
    const { notKept } = await store.save("t", put(write(900)));
    expect(notKept).toEqual([
      {
        key: keyOf(900),
        reason:
          "dohc keeps at most 200 unsaved changes per table on this computer, and it already has 200.",
      },
    ]);
    expect(await ids()).toHaveLength(MAX_OFFLINE_WRITES_PER_TABLE);
  });

  it("let small changes in past a large one that doesn't fit", async () => {
    const large = write(1, "x".repeat(MAX_OFFLINE_WRITES_BYTES));
    const { notKept } = await open().save("t", put(large, write(2)));
    expect(notKept).toEqual([
      {
        key: keyOf(1),
        reason: expect.stringContaining(`at most ${MAX_OFFLINE_WRITES_BYTES} bytes`),
      },
    ]);
    expect(await ids()).toEqual([2]);
  });

  it("always let a kept change take its request, and read the file back", async () => {
    const value = "x".repeat(MAX_OFFLINE_WRITES_BYTES - 2000);
    await open().save("t", put(write(1, value)));
    expect(await open().save("t", put(sent(1, value)))).toEqual({
      notKept: [],
      gone: [],
    });
    const asides: string[] = [];
    const [kept] = await open({ onSetAside: (path) => asides.push(path) }).read("t", signal);
    expect(kept).toMatchObject({ uncertain: true, sentRequest: { idempotencyKey: keyOf(1) } });
    expect(asides).toEqual([]);
    expect((await open().save("t", put(write(2)))).notKept).toHaveLength(1);
  });

  it("take a new one in the room of one that goes in the same save", async () => {
    const store = open();
    await store.save("t", put(write(1, "x".repeat(MAX_OFFLINE_WRITES_BYTES - 1_000))));
    expect((await store.save("t", put(write(2, "y".repeat(2_000))))).notKept).toHaveLength(1);
    const change = { ...remove(1), ...put(write(2, "y".repeat(2_000))), remove: [keyOf(1)] };
    expect(await store.save("t", change)).toEqual({ notKept: [], gone: [] });
    expect(await ids()).toEqual([2]);
  });

  it("keep the newer of two saves of a change after one between them failed", async () => {
    let broken = false;
    const store = open({
      authorize: () => {
        if (broken) throw new Error("disk full");
      },
    });
    const [first, second, third] = [1, 2, 3].map(() => main.listChangeArrived());
    await store.save("t", put(write(1, "second")), { arrival: second! });
    broken = true;
    await expect(store.save("t", put(write(1, "third")), { arrival: third! })).rejects.toThrow(
      "disk full",
    );
    broken = false;
    await store.save("t", put(write(1, "first")), { arrival: first! });
    expect((await open().read("t", signal))[0]!.values.name!.value).toBe("second");
  });

  it("take nothing new while signed out, and still forget", async () => {
    await open().save("t", put(write(1), write(2)));
    const store = open();
    const { notKept } = await store.save("t", put(write(3)), { removeOnly: true });
    expect(notKept.map(({ key }) => key)).toEqual([keyOf(3)]);
    await store.save("t", remove(1), { removeOnly: true });
    expect(await ids()).toEqual([2]);
  });
});

describe("the server's epoch", () => {
  it("is the one main knew when it first heard of the change, even if the save came later", async () => {
    let epoch: string | null = "epoch-a",
      full = true;
    const store = open({
      hostEpoch: () => epoch,
      authorize: () => {
        if (full) throw new Error("disk full");
      },
    });
    await expect(store.save("t", put(write(1)))).rejects.toThrow("disk full");
    epoch = "epoch-b";
    full = false;
    await store.save("t", put(write(1), write(2)));
    expect((await open().read("t", signal)).map((entry) => entry.hostEpoch)).toEqual([
      "epoch-a",
      "epoch-b",
    ]);
    expect(store.check([keyOf(1), keyOf(2)], "epoch-b").otherEpoch).toEqual([keyOf(1)]);
  });

  it("stays the saved one when a window updates the change before anything read it", async () => {
    await open().save("t", put(write(1)));
    await restart();
    const later = open({ hostEpoch: () => "epoch-b" });
    await later.save("t", put(sent(1)));
    expect(later.check([keyOf(1)], "epoch-b").otherEpoch).toEqual([keyOf(1)]);
  });

  it("counts as changed when none was known", async () => {
    const store = open({ hostEpoch: () => null });
    await store.save("t", put(write(1)));
    expect(store.check([keyOf(1), keyOf(7)], "epoch-a").otherEpoch).toEqual([keyOf(1), keyOf(7)]);
  });
});

describe("a file dohc can't read", () => {
  it.each([
    ["damaged", '{"version":2,"bind'],
    ["of another owner", '{"version":2,"binding":"someone-else","tables":{}}'],
    ["too large", " ".repeat(5 * 1024 * 1024 + 1)],
  ])("is moved aside, not overwritten, when it is %s", async (_, content) => {
    await writeFile(join(dir, NEW), content);
    const asides: string[] = [];
    await open({ onSetAside: (path) => asides.push(path) }).save("t", put(write(1)));
    expect(asides).toHaveLength(1);
    expect(await readFile(asides[0]!, "utf8")).toBe(content);
    expect(await ids()).toEqual([1]);
    expect(await main.offlineWritesInFolder(dir, "owner")).toMatchObject({ unreadable: true });
  });

  it("is kept beside the older file when both are damaged", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    try {
      await writeFile(join(dir, NEW), "damaged new");
      await writeFile(join(dir, OLD), "damaged old");
      await open().save("t", put(write(1)));
      const kept = (await readdir(dir)).filter((name) => name !== NEW);
      const texts = await Promise.all(kept.map((name) => readFile(join(dir, name), "utf8")));
      expect(texts.sort()).toEqual(["damaged new", "damaged old"]);
    } finally {
      now.mockRestore();
    }
  });

  it("stays where it is when a newer dohc wrote it", async () => {
    const content = '{"version":4,"binding":"owner","tables":{}}';
    await writeFile(join(dir, NEW), content);
    await expect(open().save("t", put(write(1)))).rejects.toThrow("Update dohc");
    expect(await readdir(dir)).toEqual([NEW]);
    expect(await readFile(join(dir, NEW), "utf8")).toBe(content);
    expect(await main.offlineWritesInFolder(dir, "owner")).toMatchObject({ unreadable: true });
  });

  it("is never followed through a link", async () => {
    const outside = join(dir, "outside.json");
    await writeFile(outside, "{}");
    await symlink(outside, join(dir, NEW));
    await open().save("t", put(write(1)));
    expect(await readFile(outside, "utf8")).toBe("{}");
    expect(await ids()).toEqual([1]);
  });

  it("goes with the rest when the copy is cleared", async () => {
    await writeFile(join(dir, NEW), "damaged");
    const store = open();
    await store.save("t", put(write(1)));
    await writeFile(join(dir, `${NEW}.tmp-1-x`), "half");
    await writeFile(join(dir, "replica.sqlite"), "records");
    await store.clear();
    expect(await readdir(dir)).toEqual(["replica.sqlite"]);
  });
});

describe("the file of an earlier dohc", () => {
  it("moves in whole, with each table's epoch and order", async () => {
    await writeFile(
      join(dir, OLD),
      oldFile({
        t: { hostEpoch: "epoch-old", ids: [40, 30] },
        other: { hostEpoch: null, ids: [50] },
      }),
    );
    const store = open();
    await store.save("t", put(write(2_000_000)));
    expect((await store.read("t", signal)).map(({ key, hostEpoch }) => [key, hostEpoch])).toEqual([
      [keyOf(40), "epoch-old"],
      [keyOf(30), "epoch-old"],
      [keyOf(2_000_000), "epoch-a"],
    ]);
    expect(await store.read("other", signal)).toMatchObject([{ key: keyOf(50), hostEpoch: null }]);
    expect(await readdir(dir)).toEqual([NEW]);
  });

  it("is counted before a list opens, and once when both files hold a change", async () => {
    await writeFile(join(dir, OLD), oldFile({ t: { hostEpoch: "epoch-a", ids: [1, 2] } }));
    expect(await main.offlineWritesInFolder(dir, "owner")).toEqual({
      writes: [
        { key: keyOf(1), tableId: "t", uncertain: false },
        { key: keyOf(2), tableId: "t", uncertain: false },
      ],
      unreadable: false,
    });
    const old = await readFile(join(dir, OLD), "utf8");
    await open().read("t", signal);
    await restart();
    // dohc stopped after it wrote the newer file and before it removed the older one.
    await writeFile(join(dir, OLD), old);
    expect((await main.offlineWritesInFolder(dir)).writes).toHaveLength(2);
    expect(await ids()).toEqual([1, 2]);
    expect(await readdir(dir)).toEqual([NEW]);
  });

  it("brings nothing back when it couldn't be removed at first", async () => {
    await writeFile(join(dir, OLD), oldFile({ t: { hostEpoch: "epoch-a", ids: [1, 2] } }));
    const disk = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    let locked = true;
    vi.doMock("node:fs/promises", () => ({
      ...disk,
      rm: async (...[path, options]: Parameters<typeof disk.rm>) => {
        if (locked && String(path).endsWith(OLD)) throw new Error("EPERM");
        await disk.rm(path, options);
      },
    }));
    try {
      await restart();
      const store = open();
      await expect(store.save("t", remove(1))).rejects.toThrow("EPERM");
      expect((await readdir(dir)).sort()).toEqual([NEW, OLD]);
      expect((await main.offlineWritesInFolder(dir, "owner")).writes).toHaveLength(2);
      locked = false;
      await store.save("t", remove(1));
      expect(await readdir(dir)).toEqual([NEW]);
    } finally {
      vi.doUnmock("node:fs/promises");
    }
    await restart();
    expect(await ids()).toEqual([2]);
  });
});

it("a kill at any point leaves the last answered state or a later one", async () => {
  const bundle = join(dir, "store.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("./offlineCollectionWrites.ts", import.meta.url))],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: bundle,
    logLevel: "silent",
    banner: {
      js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
  });
  const loop = join(dir, "loop.mjs");
  await writeFile(
    loop,
    `import { createOfflineCollectionWriteStore } from "./store.mjs";
const store = createOfflineCollectionWriteStore({ directory: process.argv[2], binding: "owner", hostEpoch: () => "epoch-a", authorize() {} });
const template = ${JSON.stringify(write(1, "x".repeat(20_000)))};
const keyOf = ${keyOf.toString()};
for (let n = 1; ; n++) {
  await store.save("t", { put: [{ ...template, order: n, key: keyOf(n) }], remove: n > 5 ? [keyOf(n - 5)] : [] });
  process.stdout.write(n + "\\n");
}`,
  );
  /** The state after change \`n\`: the last five changes. */
  const state = (n: number) =>
    Array.from({ length: Math.min(n, 5) }, (_, at) => n - Math.min(n, 5) + 1 + at);
  const round = async (lane: number, turn: number) => {
    const folder = join(dir, `${lane}-${turn}`);
    await mkdir(folder);
    const child = spawn(process.execPath, [loop, folder], { stdio: ["ignore", "pipe", "ignore"] });
    let answered = 0;
    const closed = new Promise((resolve) => child.once("close", resolve));
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.stdout.on("data", (text: Buffer) => {
        answered = Number(text.toString().trim().split("\n").at(-1));
        resolve();
      });
      void closed.then(() => resolve());
    });
    await new Promise((resolve) => setTimeout(resolve, Math.random() * 60));
    child.kill("SIGKILL");
    await closed;
    const found = await ids(open({ directory: folder }));
    expect(answered).toBeGreaterThan(0);
    expect(found.at(-1)).toBeGreaterThanOrEqual(answered);
    expect(found).toEqual(state(found.at(-1)!));
  };
  await Promise.all(
    [0, 1, 2, 3].map(async (lane) => {
      for (let turn = 0; turn < 6; turn++) await round(lane, turn);
    }),
  );
}, 60_000);

it("main remembers a change it couldn't save until it is saved or removed", () => {
  const tracker = main.createUnpersistedOfflineWritesTracker();
  tracker.note(1, "owner-a", ["k1", "k2"]);
  tracker.note(2, "owner-a", ["k3"]);
  tracker.settled(1, ["k2"]);
  expect([...tracker.pendingKeysForOtherAccount("owner-b")]).toEqual(["k1", "k3"]);
  expect(tracker.pendingKeysForOtherAccount("owner-a").size).toBe(0);
  tracker.clearOtherOwners("owner-b");
  expect(tracker.pendingKeysForOtherAccount("owner-b").size).toBe(0);
});
