import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MAX_OFFLINE_WRITES_BYTES,
  MAX_OFFLINE_WRITES_PER_TABLE,
  type PersistedOfflineWrite,
} from "../ipc/offlineCollectionWritesContract";
import {
  createOfflineCollectionWriteStore,
  createUnpersistedOfflineWritesTracker,
  offlineWritesInFolder,
} from "./offlineCollectionWrites";

const field = {
  fieldId: "name",
  name: "Name",
  type: "text" as const,
  required: true,
  unique: false,
};
const keyOf = (id: number) => `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`;
const write = (id: number, value = "Alicia"): PersistedOfflineWrite => ({
  id,
  key: keyOf(id),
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
  put: writes.map((entry) => ({ write: entry, kept: false })),
  remove: [],
});
const update = (...writes: PersistedOfflineWrite[]) => ({
  put: writes.map((entry) => ({ write: entry, kept: true })),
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
            const { id: _, ...old } = write(id);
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

type Options = Parameters<typeof createOfflineCollectionWriteStore>[0];
const open = (options: Partial<Options> = {}) =>
  createOfflineCollectionWriteStore({
    directory: dir,
    binding: "owner",
    hostEpoch: () => "epoch-a",
    authorize: (given) => given?.throwIfAborted(),
    ...options,
  });
const ids = async (store = open(), table = "t") =>
  (await store.read(table, signal)).map((entry) => entry.id);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dohc-list-changes-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("the list changes kept on this computer", () => {
  it("come back after a restart, each with its epoch, and go when removed", async () => {
    await open().save("t", put(write(1), sent(2)), signal);
    expect(await open().read("t", signal)).toEqual([
      { ...write(1), hostEpoch: "epoch-a" },
      { ...sent(2), hostEpoch: "epoch-a" },
    ]);
    await open().save("t", remove(1, 2), signal);
    expect(await ids()).toEqual([]);
    expect(await readdir(dir)).toEqual([]);
  });

  it("stay when another window saves without having read them", async () => {
    await open().save("t", put(write(1)), signal);
    await open().save("t", put(write(2)), signal);
    await open().save("other", put(write(3)), signal);
    expect(await ids()).toEqual([1, 2]);
    expect(await ids(open(), "other")).toEqual([3]);
  });

  it("don't come back once another window discarded them", async () => {
    const store = open();
    await store.save("t", put(write(1)), signal);
    await store.save("t", remove(1), signal);
    expect(await store.save("t", update(sent(1)), signal)).toEqual({
      notKept: [],
      gone: [keyOf(1)],
    });
    expect(await ids()).toEqual([]);
  });

  it("keep the order the person made them in, whatever order they were saved in", async () => {
    await open().save("t", put(write(5)), signal);
    await open().save("t", put(write(3), write(9)), signal);
    expect(await ids()).toEqual([3, 5, 9]);
  });

  it("join the saves that wait into few writes, and answer each", async () => {
    let writes = 0;
    const store = open({
      authorize: (given) => {
        // Only a write of the file asks without a request's own signal.
        if (!given) writes++;
      },
    });
    const answers = await Promise.all(
      Array.from({ length: 100 }, (_, at) => store.save("t", put(write(at + 1)), signal)),
    );
    expect(answers).toHaveLength(100);
    expect(answers.every(({ notKept }) => notKept.length === 0)).toBe(true);
    expect((await ids()).length).toBe(100);
    expect(writes).toBeLessThanOrEqual(2);
  });

  it("refuse only the request whose window has gone", async () => {
    const store = open(),
      gone = new AbortController();
    const first = store.save("t", put(write(1)), gone.signal),
      second = store.save("t", put(write(2)), signal);
    gone.abort(new Error("closed"));
    await expect(first).rejects.toThrow("closed");
    await second;
    expect(await ids()).toEqual([2]);
  });
});

describe("the limits", () => {
  it("keep what fits and name each change that doesn't, with the limit and the count", async () => {
    const store = open();
    const all = Array.from({ length: MAX_OFFLINE_WRITES_PER_TABLE }, (_, at) => write(at + 1));
    await store.save("t", put(...all), signal);
    const { notKept } = await store.save("t", put(write(900)), signal);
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
    const { notKept } = await open().save("t", put(large, write(2)), signal);
    expect(notKept).toEqual([
      { key: keyOf(1), reason: expect.stringContaining(`at most ${MAX_OFFLINE_WRITES_BYTES} bytes`) },
    ]);
    expect(await ids()).toEqual([2]);
  });

  it("always let a kept change take its request, and read the file back", async () => {
    const value = "x".repeat(MAX_OFFLINE_WRITES_BYTES - 2000);
    await open().save("t", put(write(1, value)), signal);
    expect(await open().save("t", update(sent(1, value)), signal)).toEqual({
      notKept: [],
      gone: [],
    });
    const asides: string[] = [];
    const [kept] = await open({ onSetAside: (path) => asides.push(path) }).read("t", signal);
    expect(kept).toMatchObject({ uncertain: true, sentRequest: { idempotencyKey: keyOf(1) } });
    expect(asides).toEqual([]);
    expect((await open().save("t", put(write(2)), signal)).notKept).toHaveLength(1);
  });

  it("take nothing new while signed out, and still forget", async () => {
    await open().save("t", put(write(1), write(2)), signal);
    const store = open();
    const { notKept } = await store.save("t", put(write(3)), signal, { removeOnly: true });
    expect(notKept.map(({ key }) => key)).toEqual([keyOf(3)]);
    await store.save("t", remove(1), signal, { removeOnly: true });
    expect(await ids()).toEqual([2]);
  });
});

describe("the server's epoch", () => {
  it("is the one main knew when it first heard of the change, even if the save came later", async () => {
    let epoch: string | null = "epoch-a",
      full = true;
    const store = open({
      hostEpoch: () => epoch,
      authorize: (given) => {
        if (full && !given) throw new Error("disk full");
      },
    });
    await expect(store.save("t", put(write(1)), signal)).rejects.toThrow("disk full");
    epoch = "epoch-b";
    full = false;
    await store.save("t", put(write(1), write(2)), signal);
    expect((await open().read("t", signal)).map((entry) => entry.hostEpoch)).toEqual([
      "epoch-a",
      "epoch-b",
    ]);
    expect(store.underOtherEpoch([keyOf(1), keyOf(2)], "epoch-b")).toEqual([keyOf(1)]);
  });

  it("stays the saved one when a window updates the change before anything read it", async () => {
    await open().save("t", put(write(1)), signal);
    const later = open({ hostEpoch: () => "epoch-b" });
    await later.save("t", update(sent(1)), signal);
    expect(later.underOtherEpoch([keyOf(1)], "epoch-b")).toEqual([keyOf(1)]);
  });

  it("counts as changed when none was known", async () => {
    const store = open({ hostEpoch: () => null });
    await store.save("t", put(write(1)), signal);
    expect(store.underOtherEpoch([keyOf(1), keyOf(7)], "epoch-a")).toEqual([keyOf(1), keyOf(7)]);
  });
});

describe("a file dohc can't read", () => {
  it.each([
    ["damaged", '{"version":2,"bind'],
    ["from a newer dohc", '{"version":3,"binding":"owner","tables":{}}'],
    ["of another owner", '{"version":2,"binding":"someone-else","tables":{}}'],
    ["too large", " ".repeat(4 * 1024 * 1024 + 1)],
  ])("is moved aside, not overwritten, when it is %s", async (_, content) => {
    await writeFile(join(dir, NEW), content);
    const asides: string[] = [];
    await open({ onSetAside: (path) => asides.push(path) }).save("t", put(write(1)), signal);
    expect(asides).toHaveLength(1);
    expect(await readFile(asides[0]!, "utf8")).toBe(content);
    expect(await ids()).toEqual([1]);
    expect(await offlineWritesInFolder(dir, "owner")).toMatchObject({ unreadable: true });
  });

  it("is never followed through a link", async () => {
    const outside = join(dir, "outside.json");
    await writeFile(outside, "{}");
    await symlink(outside, join(dir, NEW));
    await open().save("t", put(write(1)), signal);
    expect(await readFile(outside, "utf8")).toBe("{}");
    expect(await ids()).toEqual([1]);
  });

  it("goes with the rest when the copy is cleared", async () => {
    await writeFile(join(dir, NEW), "damaged");
    const store = open();
    await store.save("t", put(write(1)), signal);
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
    await store.save("t", put(write(2_000_000)), signal);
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
    expect(await offlineWritesInFolder(dir, "owner")).toEqual({
      writes: [
        { key: keyOf(1), tableId: "t", uncertain: false },
        { key: keyOf(2), tableId: "t", uncertain: false },
      ],
      unreadable: false,
    });
    const old = await readFile(join(dir, OLD), "utf8");
    await open().read("t", signal);
    // dohc stopped after it wrote the newer file and before it removed the older one.
    await writeFile(join(dir, OLD), old);
    expect((await offlineWritesInFolder(dir)).writes).toHaveLength(2);
    expect(await ids()).toEqual([1, 2]);
    expect(await readdir(dir)).toEqual([NEW]);
  });

  it("stays, and nothing else is saved, while it can't be removed", async () => {
    await writeFile(join(dir, OLD), oldFile({ t: { hostEpoch: "epoch-a", ids: [1] } }));
    const locked = open({
      authorize: (given) => {
        if (!given) throw new Error("no write now");
      },
    });
    await expect(locked.save("t", remove(1), signal)).rejects.toThrow("no write now");
    expect(await readdir(dir)).toEqual([OLD]);
    expect(await ids()).toEqual([1]);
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
  await store.save("t", { put: [{ write: { ...template, id: n, key: keyOf(n) }, kept: false }], remove: n > 5 ? [keyOf(n - 5)] : [] }, new AbortController().signal);
  process.stdout.write(n + "\\n");
}`,
  );
  /** The state after change \`n\`: the last five changes. */
  const state = (n: number) => Array.from({ length: Math.min(n, 5) }, (_, at) => n - Math.min(n, 5) + 1 + at);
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
  const tracker = createUnpersistedOfflineWritesTracker();
  tracker.note(1, "home\0list\0t", "owner-a", ["k1", "k2"]);
  tracker.note(2, "other\0list\0t", "owner-a", ["k3"]);
  tracker.settled(1, ["k2"]);
  expect([...tracker.pendingKeysForOtherAccount("owner-b")]).toEqual(["k1", "k3"]);
  expect(tracker.pendingKeysForOtherAccount("owner-a").size).toBe(0);
  tracker.clearWorkspace("home");
  expect([...tracker.pendingKeysForOtherAccount("owner-b")]).toEqual(["k3"]);
  tracker.clearOtherOwners("owner-b");
  expect(tracker.pendingKeysForOtherAccount("owner-b").size).toBe(0);
});
