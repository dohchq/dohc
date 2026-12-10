import { afterEach, expect, it, vi } from "vitest";
import type { DatasetDescription } from "@dohc/security-contract/dataset";
import { collectionsServer, createServerHomeData } from "./collectionsHome";
import { id, startTestRelay, unanswered } from "./serverCollectionsTestRelay";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function relayWithCollection() {
  const relay = await startTestRelay();
  cleanups.push(() => relay.close());
  await relay.activate();
  return relay;
}

it.each([
  ["syncing", { remote: { serverUrl: "https://a.test", ownerUserId: "u" } }, "https://a.test"],
  [
    "received as a share",
    { shareView: {}, remote: { serverUrl: "https://a.test", ownerUserId: "u" } },
    null,
  ],
])("a workspace %s keeps its Collections on %s", (_kind, entry, server) => {
  expect(
    collectionsServer(entry as Parameters<typeof collectionsServer>[0])?.serverUrl ?? null,
  ).toBe(server);
});

it("lets a second computer list, read and change a Collection on the workspace's server", async () => {
  const relay = await relayWithCollection();
  const first = await relay.computer(),
    second = await relay.computer();
  // A third computer adds the record: a read within 1 s of a computer's own
  // change shows that computer's copy without asking the server.
  await (await relay.computer()).write(id(5), { values: { [id(4)]: "First" } });
  expect(await first.read()).toMatchObject({ result: [{ id: 1, name: "First" }] });

  expect((await second.data.list({})).datasets.map((dataset) => dataset.datasetId)).toEqual([
    id(1),
  ]);
  expect(await second.read()).toMatchObject({ result: [{ id: 1, name: "First" }] });
  await second.write(id(7), { id: 1, name: "Renamed" });
  // The first computer shows its copy at once, then the copy comes up to date.
  const updated = first.updated(id(1));
  await first.read();
  await updated;
  expect(await first.read()).toMatchObject({ result: [{ id: 1, name: "Renamed" }] });
}, 60_000);

it("offline, lists and reads what this computer kept, and refuses a change at once without applying it", async () => {
  const relay = await relayWithCollection();
  const computer = await relay.computer();
  // Another computer makes the change, so this one's read asks the server.
  await (await relay.computer()).write(id(5), { values: { [id(4)]: "First" } });
  await computer.data.list({});
  await computer.read();

  computer.offline(true);
  expect((await computer.data.list({})).datasets.map((dataset) => dataset.datasetId)).toEqual([
    id(1),
  ]);
  // The read shows the copy at once, then finds out the server is out of reach.
  const found = computer.updated(id(1));
  expect(await computer.read()).toMatchObject({ result: [{ id: 1, name: "First" }] });
  await found;
  expect(await computer.read()).toMatchObject({
    result: [{ id: 1, name: "First" }],
    copy: { offline: true },
  });
  const started = performance.now();
  // A refusal tells the window that nothing ran, so it shows the true value and keeps nothing to send later.
  const refused = expect.objectContaining({
    code: "operation_refused",
    message: `dohc did not save this change. This Collection is read-only until ${relay.host} is reachable.`,
    refusal: expect.objectContaining({ code: "offline" }),
  });
  await expect(computer.write(id(7), { id: 1, name: "Offline" })).rejects.toEqual(refused);
  expect(performance.now() - started).toBeLessThan(1000);
  // The same, once this computer's copy knows it is offline.
  await expect(computer.write(id(7), { id: 1, name: "Offline" })).rejects.toEqual(refused);

  const back = computer.updated(id(1));
  computer.offline(false);
  await computer.read();
  await back;
  expect(await computer.read()).toMatchObject({
    result: [{ id: 1, name: "First" }],
    copy: { offline: false },
  });
}, 60_000);

/** Fails when `work` takes longer than `ms`: a read that waits on the network. */
function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`It waited more than ${ms} ms.`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

it("brings an open Collection up to date by itself: another computer's change, the server going and coming back", async () => {
  const relay = await relayWithCollection();
  const computer = await relay.computer({ retryMs: 50 }),
    other = await relay.computer();
  await other.write(id(5), { values: { [id(4)]: "First" } });
  await computer.open();
  await computer.read();

  // Another computer's change: the read shows the kept copy, then the copy says it changed.
  await other.write(id(7), { id: 1, name: "Renamed" });
  let changed = computer.updated(id(1));
  await computer.read();
  await changed;
  expect(await computer.read()).toMatchObject({ result: [{ id: 1, name: "Renamed" }] });

  // The server goes: the copy finds out and says so.
  computer.server("error");
  changed = computer.updated(id(1));
  await computer.open();
  await changed;
  expect(await computer.open()).toMatchObject({ copy: { offline: true } });

  // It comes back: the copy finds out without anyone asking.
  changed = computer.updated(id(1));
  computer.server("online");
  await changed;
  expect(await computer.open()).toMatchObject({ copy: { offline: false } });
}, 60_000);

// A server with `count` Collections, and a list saved in memory.
function savedListOf(count: number) {
  const describe = (n: number): DatasetDescription => ({
    datasetId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    name: `Collection ${n}`,
    revision: 1,
    revisionSha256: "a".repeat(64),
    tables: [],
    operations: [],
  });
  const all = Array.from({ length: count }, (_, n) => describe(n + 1));
  let kept: unknown,
    offline = false,
    changes = 0,
    saved = () => {};
  const data = createServerHomeData({
    host: "relay.test",
    list: async ({ after, limit = 50 }) => {
      if (offline) throw new TypeError("fetch failed");
      const rest = all.filter((dataset) => dataset.datasetId > (after ?? ""));
      return {
        datasets: rest.slice(0, limit),
        nextCursor: rest.length > limit ? rest[limit - 1]!.datasetId : null,
      };
    },
    copy: () => Promise.reject(Error("No Collection opens here.")),
    saved: {
      read: async () => kept ?? Promise.reject(Error("Nothing saved.")),
      update: async (change) => {
        kept = change(kept) ?? kept;
        saved();
      },
    },
    changed: () => changes++,
  });
  const listed = async () => {
    const ids: string[] = [];
    for (let after: string | null | undefined; after !== null;) {
      const page = await data.list({ limit: 50, ...(after ? { after } : {}) });
      ids.push(...page.datasets.map((dataset) => dataset.datasetId));
      after = page.nextCursor;
    }
    return ids;
  };
  return {
    ids: () => all.map((dataset) => dataset.datasetId),
    data,
    listed,
    add: () => all.push(describe(all.length + 1)),
    offline: (value: boolean) => (offline = value),
    changes: () => changes,
    /** The next save of the list. */
    saved: () => new Promise<void>((resolve) => (saved = resolve)),
  };
}
it("lists a Collection added past the end of a list it saved whole, online and offline", async () => {
  const server = savedListOf(50);
  expect(await server.listed()).toEqual(server.ids());
  // Another computer adds Collection 51.
  server.add();
  const saved = server.saved();
  // The saved list answers, and the server's answer says the list goes on.
  expect((await server.data.list({ limit: 50 })).nextCursor).toBeNull();
  await saved;
  expect((await server.data.list({ limit: 50 })).nextCursor).toBe(server.ids()[49]);
  await vi.waitFor(() => expect(server.changes()).toBe(1));
  expect(await server.listed()).toEqual(server.ids());
  server.offline(true);
  expect(await server.listed()).toEqual(server.ids());
});

it("reads the kept copy at once while it brings in the server's history, and says when that stalls", async () => {
  const relay = await relayWithCollection();
  const computer = await relay.computer({ slowMs: 200 }),
    other = await relay.computer();
  await other.write(id(5), { values: { [id(4)]: "First" } });
  await computer.open();
  await computer.read();
  await other.write(id(7), { id: 1, name: "Renamed" });
  // The server says where its history ends, then sends none of it.
  let asked!: () => void;
  const historyAsked = new Promise<void>((resolve) => (asked = resolve));
  computer.around((path, go, signal) => {
    if (!path.endsWith("/replica/page")) return go();
    asked();
    return unanswered(15_000, signal);
  });
  const stalled = computer.updated(id(1));
  await computer.read();
  await historyAsked;
  expect(await within(500, computer.read())).toMatchObject({
    result: [{ id: 1, name: "First" }],
  });
  await within(1000, stalled);
  expect(await computer.open()).toMatchObject({ copy: { offline: true } });
}, 60_000);
