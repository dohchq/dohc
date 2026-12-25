import { mkdir, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { initializeAppDatabase } from "@dohc/app-backend-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { collectionFiles } from "../testing/collectionFiles";
import { unguardedCollections } from "../testing/collectionsHolder";
import { createDatasetFixtureCompiler } from "../testing/datasetFixtureCompiler";
import { openedLocalState } from "../testing/preparedLocalState";
import type { KeptCollection } from "./copyWorkspaceCollections";
import { createLocalDatasetHost } from "./localDatasetHost";
import { copiedRecords, takeRecords, type WorkspaceCollections } from "./privateCopyRecords";
import { createTestScratch } from "./testTemp";

const disk = vi.hoisted(() => ({ confirms: true }));
vi.mock("../atomicReplaceFile", async (original) => {
  const real = await original<typeof import("../atomicReplaceFile")>();
  return {
    ...real,
    atomicWriteFile: async (...args: Parameters<typeof real.atomicWriteFile>) => {
      await real.atomicWriteFile(...args);
      if (!disk.confirms) throw new Error("The disk didn't confirm the new file.");
    },
  };
});

const compile = createDatasetFixtureCompiler();
const orders = collectionFiles("Orders", 1);
const { datasetId } = orders.revision;
let scratch: string;
let root: string;
let copy: { workspaceId: string; rootPath: string };
const closing: (() => Promise<void>)[] = [];

beforeEach(async () => {
  scratch = await createTestScratch("dohc-copy-records-");
  root = join(scratch, "shop");
  copy = { workspaceId: "copy", rootPath: join(scratch, "copy") };
  await openedLocalState(copy);
});
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
  await rm(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
});

const put = async (files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return Object.keys(files);
};
const emptyDatabase = ({ revision, schemaSql }: typeof orders) =>
  initializeAppDatabase({
    schemaSql,
    tables: revision.definition.tables.map(({ sqlName }) => sqlName),
    journaled: true,
  });
/** A workspace's own store, and the calls an app would make there. */
async function store(workspaceId: string, rootPath: string) {
  await openedLocalState({ workspaceId, rootPath });
  const host = await createLocalDatasetHost({
    ...{ workspaceId, workspaceRoot: rootPath },
    localPersonId: () => "person",
    compile,
    holder: unguardedCollections,
  });
  closing.push(() => host.close());
  const call = (operationId: string, input: Record<string, string>, idempotencyKey: string) => ({
    ...{ datasetId, operationId, input, idempotencyKey },
    ...{ revision: 1, revisionSha256: orders.revision.revisionSha256 },
  });
  return {
    host,
    add: (name: string) => host.action(call(orders.operations.add, { name }, name)),
    names: async () => {
      const { result } = await host.query(call(orders.operations.list, {}, "read"));
      return (result as { name: string }[]).map(({ name }) => name);
    },
  };
}
const inFile = (file: string) => {
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    return database.prepare("SELECT name FROM items ORDER BY id").all();
  } finally {
    database.close();
  }
};
const take = (paths: readonly string[], from: Partial<WorkspaceCollections> | Error, nowMs = 7) =>
  takeRecords(
    copy,
    {
      ...{ rootPath: root, paths },
      collections: async () => {
        if (from instanceof Error) throw from;
        return { local: null, synced: false, server: async () => null, ...from };
      },
    },
    nowMs,
  );
const folder = (...names: string[]) => join(copy.rootPath, ".dohc", "local", "records", ...names);

it("holds what the workspace's own store held, and starts the Collection from it", async () => {
  const shop = await store("shop", root);
  const paths = await put(orders.files);
  // Nobody has approved the Collection yet, so it has no records to bring.
  expect(await take(paths, { local: shop.host })).toEqual({ records: [], recordsLeftOut: [] });

  const { revision, schemaSql, operationSource } = orders;
  const records = await emptyDatabase(orders);
  await shop.host.startWithRecords({ revision, schemaSql, operationSource, records });
  await shop.add("Tea");
  // A change to the files that nobody approved doesn't change the rules the records fit.
  await put({ "Orders/schema.sql": "CREATE TABLE other(id INTEGER PRIMARY KEY);" });
  const first = await take(paths, { local: shop.host });
  expect(first).toEqual({
    records: [{ name: "Orders", file: expect.any(String), savedAtMs: 7 }],
    recordsLeftOut: [],
  });
  const { file } = first.records[0]!;
  expect(inFile(file)).toEqual([{ name: "Tea" }]);

  const copied = (await copiedRecords(copy.rootPath, datasetId))!;
  expect(copied).toMatchObject({ savedAtMs: 7, start: { revision, schemaSql, operationSource } });
  const tried = await store("tried", join(scratch, "tried"));
  await tried.host.startWithRecords(copied.start);
  await tried.add("Only here");
  expect(await tried.names()).toEqual(["Tea", "Only here"]);
  expect(await shop.names()).toEqual(["Tea"]);
  expect(inFile(file)).toEqual([{ name: "Tea" }]);
});

it("switches to new records whole, also while something reads the old ones", async () => {
  const shop = await store("shop", root);
  const paths = await put(orders.files);
  const { revision, schemaSql, operationSource } = orders;
  const records = await emptyDatabase(orders);
  await shop.host.startWithRecords({ revision, schemaSql, operationSource, records });
  const { file } = (await take(paths, { local: shop.host })).records[0]!;
  // What an update that never finished leaves changes nothing.
  await writeFile(folder(datasetId, "records-00000000.sqlite"), "half");
  const own = ["by-month.csv", `${basename(file)}.bak`];
  for (const name of own) await writeFile(folder(datasetId, name), "someone's own");
  expect(await copiedRecords(copy.rootPath, datasetId)).toMatchObject({ savedAtMs: 7 });

  await shop.add("Tea");
  const open = new DatabaseSync(file, { readOnly: true });
  try {
    open.prepare("SELECT count(*) FROM items").get();
    const taken = await take(paths, { local: shop.host }, 8);
    expect(taken).toMatchObject({ records: [{ savedAtMs: 8 }], recordsLeftOut: [] });
    expect(inFile(taken.records[0]!.file)).toEqual([{ name: "Tea" }]);
  } finally {
    open.close();
  }
  // New rules can be in place without the disk confirming it.
  disk.confirms = false;
  const unconfirmed = await take(paths, { local: shop.host }, 9).finally(() => {
    disk.confirms = true;
  });
  expect(unconfirmed).toMatchObject({ records: [{ savedAtMs: 9 }], recordsLeftOut: [] });
  const last = (await take(paths, { local: shop.host }, 10)).records[0]!.file;
  expect((await readdir(folder(datasetId))).sort()).toEqual(
    [...own, basename(last), "rules.json"].sort(),
  );
});

it("never follows a link out of the copy", async () => {
  const shop = await store("shop", root);
  const paths = await put(orders.files);
  const { revision, schemaSql, operationSource } = orders;
  const records = await emptyDatabase(orders);
  await shop.host.startWithRecords({ revision, schemaSql, operationSource, records });
  const elsewhere = join(scratch, "elsewhere");
  for (const made of [elsewhere, folder()]) await mkdir(made, { mode: 0o700 });
  await symlink(elsewhere, folder(datasetId), "junction");
  expect(await take(paths, { local: shop.host })).toMatchObject({
    records: [],
    recordsLeftOut: [{ name: "Orders", reason: expect.stringContaining("records") }],
  });
  expect(await readdir(elsewhere)).toEqual([]);
});

it("says why records didn't come, and keeps the ones the copy has", async () => {
  const paths = await put(orders.files);
  const kept: KeptCollection = {
    revision: orders.revision,
    savedAtMs: 5,
    archived: false,
    unsent: 2,
    records: async (signal) => {
      signal.throwIfAborted();
      return { bytes: await emptyDatabase(orders), savedAtMs: 5 };
    },
  };
  const from = (answer: Awaited<ReturnType<WorkspaceCollections["server"]>>) => ({
    synced: true,
    server: async () => answer,
  });
  const reason = async (source: Partial<WorkspaceCollections> | Error) => {
    const { records, recordsLeftOut } = await take(paths, source);
    expect(records).toMatchObject([{ name: "Orders", savedAtMs: 5 }]);
    expect(recordsLeftOut).toMatchObject([{ name: "Orders" }]);
    return recordsLeftOut[0]!.reason;
  };
  // A server's Collection comes as this computer last saved it.
  const taken = await take(paths, from(kept));
  expect(taken).toMatchObject({ records: [{ savedAtMs: 5 }], recordsLeftOut: [] });
  expect(inFile(taken.records[0]!.file)).toEqual([]);
  // An edited duplicate of its dataset.json doesn't stand in the way.
  const edited = JSON.stringify({ ...orders.revision.definition, name: "Old orders" });
  const both = [...(await put({ "Backup/dataset.json": edited })), ...paths];
  expect(await take(both, from(kept))).toMatchObject({ recordsLeftOut: [] });

  expect(await reason(from("signed-out"))).toBe(
    "Sign in to the account that synced this workspace to read its records.",
  );
  expect(await reason(from(null))).toMatch(/^This computer has no copy of its records\./u);
  expect(await reason(from({ ...kept, archived: true }))).toBe("It is archived.");
  expect(await reason(new Error("Another computer holds this workspace's records."))).toBe(
    "Another computer holds this workspace's records.",
  );
  const archived = {
    keptDatasetIds: () => [datasetId],
    transferStatus: () => null,
    approvedArtifacts: () => ({ active: false }),
    copyRecords: () => Promise.reject(new Error("never read")),
  } as unknown as WorkspaceCollections["local"];
  expect(await reason({ local: archived })).toBe("It is archived.");
  // Its approved operations are only in the files, which say something else now.
  await put({ "Orders/operations.js": `${orders.operationSource} ` });
  expect(await reason(from(kept))).toBe("Its files have changes nobody approved yet.");
  // These may be the last records anyone has, so none of this removes them.
  const none = "dohc found no records for it in the workspace now.";
  await put(orders.files);
  expect(await reason({})).toBe(none);
  await put({ "Orders/dataset.json": edited.replace(datasetId, "typo") });
  expect(await reason(from(kept))).toBe(none);
  await put({ "Orders/dataset.json": "{" });
  expect((await take(paths, from(kept))).recordsLeftOut.map(({ reason }) => reason)).toEqual([
    "Its dataset.json can't be read.",
    none,
  ]);
  // Once it went to the server, the old store's records are out of date. That
  // can be before the workspace itself has a server.
  await put(orders.files);
  const moved = {
    ...archived,
    transferStatus: () => ({ state: "imported" }),
  } as unknown as WorkspaceCollections["local"];
  expect(await reason({ local: moved })).toMatch(/^This computer has no copy of its records\./u);
  expect(await take(paths, { ...from(kept), local: moved, synced: false })).toMatchObject({
    records: [{ savedAtMs: 5 }],
    recordsLeftOut: [],
  });
});
