import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { compileDatasetOperations } from "../../../../services/sync-relay/src/datasetCompiler";
import { fixture, limits } from "../../../../services/sync-relay/src/datasetTestFixture";
import { createSyncRelayHandler } from "../../../../services/sync-relay/src/server";
import { readDatasetResponse } from "../ipc/readDatasetResponse";
import { collectionFiles } from "../testing/collectionFiles";
import { unguardedCollections } from "../testing/collectionsHolder";
import { createDatasetFixtureCompiler } from "../testing/datasetFixtureCompiler";
import { openedLocalState } from "../testing/preparedLocalState";
import { sendCollectionsUp } from "./collectionMove";
import {
  planCollections,
  type CollectionSource,
  type KeptCollection,
} from "./copyWorkspaceCollections";
import { createLocalDatasetHost } from "./localDatasetHost";
import { createOwnerDatasetCopy } from "./ownerDatasetCopy";
import type { OwnerDatasetData } from "./remoteDataset";
import { createTestScratch } from "./testTemp";

let scratch: string;
let root: string;
const closing: (() => Promise<void>)[] = [];

const put = async (files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return Object.keys(files);
};
const kept = (
  revision: KeptCollection["revision"],
  over: Partial<KeptCollection> = {},
): KeptCollection => ({
  revision,
  savedAtMs: 1,
  archived: false,
  unsent: 0,
  records: async () => ({ bytes: new Uint8Array(), savedAtMs: 1 }),
  ...over,
});
const source = (answer: Awaited<ReturnType<CollectionSource["kept"]>>): CollectionSource => ({
  notMoved: async () => new Set(),
  kept: async () => answer,
});

beforeEach(async () => {
  scratch = await createTestScratch("dohc-copy-collections-");
  root = join(scratch, "old");
  await mkdir(root);
});
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
  await rm(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
});

it("names each Collection that stays, and leaves only its own files", async () => {
  const { files, revision } = collectionFiles("Orders", 1, { revision: 3 });
  const paths = [...(await put(files)), ...(await put({ "Orders/readme.md": "Hi" }))];
  const reason = async (from: CollectionSource, listed = paths) => {
    const plan = await planCollections(root, listed, from);
    expect(plan.coming).toEqual([]);
    expect(plan.leave.has("Orders/dataset.json")).toBe(true);
    expect(plan.leave.has("Orders/readme.md")).toBe(false);
    return plan.left.map((left) => left.reason);
  };
  expect(await reason(source("signed-out"))).toEqual(["signed-out"]);
  expect(await reason(source(null))).toEqual(["no-copy"]);
  expect(await reason(source(kept(revision, { archived: true })))).toEqual(["archived"]);
  expect(
    await reason(source(kept(collectionFiles("Orders", 1, { extraField: true }).revision))),
  ).toEqual(["rules"]);
  expect(
    await reason({
      ...source(kept(revision)),
      notMoved: async () => new Set([revision.datasetId]),
    }),
  ).toEqual(["not-moved"]);
  const broken = async () => {
    throw new Error("damaged");
  };
  expect(await reason({ ...source(kept(revision)), notMoved: broken })).toEqual(["failed"]);
  expect(await reason({ ...source(null), kept: broken })).toEqual(["failed"]);
  // Its schema stays behind, so the copy would be broken.
  expect(
    await reason(
      source(kept(revision)),
      paths.filter((path) => path !== "Orders/schema.sql"),
    ),
  ).toEqual(["rules"]);
  const twice = await put({ "Again/dataset.json": files["Orders/dataset.json"]! });
  expect(await reason(source(kept(revision)), [...paths, ...twice])).toEqual([
    "duplicate",
    "duplicate",
  ]);
  const definition = files["Orders/dataset.json"]!;
  await put({ "Orders/dataset.json": "{" });
  expect(await reason(source(kept(revision)))).toEqual(["rules"]);
  // Its other files stay with it, even when dataset.json is only partly right.
  await put({
    "Orders/dataset.json": JSON.stringify({ ...JSON.parse(definition), formatVersion: 9 }),
  });
  expect((await planCollections(root, paths, source(kept(revision)))).leave).toEqual(
    new Set(["Orders/dataset.json", "Orders/schema.sql", "Orders/operations.js"]),
  );
  // Format 2 names them from its own folder, or leaves them out.
  const { datasetId } = revision;
  for (const named of [{}, { schemaPath: "schema.sql", operationsPath: "operations.js" }]) {
    await put({
      "Orders/dataset.json": JSON.stringify({ formatVersion: 2, datasetId, tables: [], ...named }),
    });
    expect((await planCollections(root, paths, source(kept(revision)))).leave).toEqual(
      new Set(["Orders/dataset.json", "Orders/schema.sql", "Orders/operations.js"]),
    );
  }
});

it("leaves one Collection with an empty schema behind and takes the others", async () => {
  const orders = collectionFiles("Orders", 1);
  const stock = collectionFiles("Stock", 2);
  const paths = await put({ ...orders.files, ...stock.files, "Orders/schema.sql": "" });
  const plan = await planCollections(root, paths, {
    notMoved: async () => new Set(),
    kept: async (id) =>
      kept([orders, stock].find((one) => one.revision.datasetId === id)!.revision),
  });
  expect(plan.left).toEqual([{ name: "Orders", reason: "rules" }]);
  expect(plan.coming.map((coming) => coming.name)).toEqual(["Stock"]);
});

it("takes a dataset.json that isn't a Collection's as an ordinary file", async () => {
  const paths = await put({ "model/dataset.json": '{"rows": 3}' });
  expect(await planCollections(root, paths, source(null))).toEqual({
    coming: [],
    left: [],
    leave: new Set(),
  });
});

it("starts changed rules with their records in a new workspace, which then goes up to a server", async () => {
  const relay = fixture();
  const directory = join(scratch, "host");
  const server = await relay.storage.createDatasetHost({
    publicEditRelease: undefined,
    directory,
    blobDirectory: join(directory, "blobs"),
    limits,
    compileOperations: compileDatasetOperations,
    onShutdownError(error) {
      throw error;
    },
  });
  closing.push(() => server.close());
  const actor = { kind: "named" as const, workspaceId: "w", userId: "owner" };
  const first = collectionFiles("Orders", 1);
  const scope = { workspaceId: "w", datasetId: first.revision.datasetId };
  await server.activate(actor, { workspaceId: "w", ...first });
  await server.invoke(actor, {
    ...scope,
    revision: 1,
    revisionSha256: first.revision.revisionSha256,
    operationId: first.operations.add,
    input: { name: "Print order" },
    idempotencyKey: "one",
    access: { kind: "data" },
  });
  const now = collectionFiles("Orders", 1, { revision: 2, extraField: true });
  const change = await server.prepareMigration(actor, {
    workspaceId: "w",
    ...now,
    expected: (await server.replicaCapture(actor, scope)).head,
    migrationSql: "ALTER TABLE items ADD COLUMN note TEXT;",
  });
  await server.approveMigration(actor, {
    ...scope,
    candidateId: change.candidateId,
    checkpointSha256: change.checkpointSha256,
  });

  await mkdir(join(scratch, "copy"));
  let online = true;
  const copy = await createOwnerDatasetCopy({
    directory: join(scratch, "copy"),
    scope,
    ownerKey: "owner",
    origin: "https://relay.test",
    assertOwner() {},
  });
  closing.push(() => copy.close());
  const signal = new AbortController().signal;
  expect(await copy.kept(signal)).toBeNull();
  const reach = () => {
    if (!online) throw new Error("The server was asked.");
  };
  await copy
    .data(
      { describe: async () => server.describe(actor, scope) } as unknown as OwnerDatasetData,
      {
        async capture() {
          reach();
          return server.replicaCapture(actor, scope);
        },
        async page(input) {
          reach();
          return server.replicaPage(actor, { ...scope, ...input });
        },
        async blob(input) {
          reach();
          return server.replicaBlob(actor, { ...scope, ...input });
        },
      },
      signal,
    )
    .invoke({
      ...scope,
      revision: 2,
      revisionSha256: now.revision.revisionSha256,
      operationId: now.operations.list,
      input: {},
      idempotencyKey: "read",
    });
  online = false;
  await copy.saveOfflineWrites(
    first.revision.definition.tables[0]!.tableId,
    {
      remove: [],
      put: [{
        order: 1,
        key: "00000000-0000-4000-8000-000000000999",
        kind: "edit",
        record: { id: 1, key: "1" },
        operationId: now.operations.add,
        values: {},
        baseVersion: 1,
        label: "Saved the edit",
        undo: false,
      }],
    },
  );

  const paths = await put(now.files);
  const plan = await planCollections(root, paths, {
    notMoved: async () => new Set(),
    kept: () => copy.kept(signal),
  });
  expect(plan.left).toEqual([]);
  const [coming] = plan.coming;
  expect(coming).toMatchObject({ name: "Orders", unsent: 1 });

  // The new workspace, on this computer only.
  const workspaceRoot = join(scratch, "new");
  await openedLocalState({ workspaceId: "new", rootPath: workspaceRoot });
  const local = await createLocalDatasetHost({
    workspaceId: "new",
    workspaceRoot,
    localPersonId: () => "person",
    compile: createDatasetFixtureCompiler(),
    holder: unguardedCollections,
  });
  closing.push(() => local.close());
  const { start } = await coming!.start(signal);
  await local.startWithRecords(start);
  await expect(local.startWithRecords(start)).rejects.toThrow(
    "This workspace already has this Collection.",
  );
  const call = (operationId: string, input: Record<string, string>, idempotencyKey: string) => ({
    datasetId: scope.datasetId,
    revision: 2,
    revisionSha256: now.revision.revisionSha256,
    operationId,
    input,
    idempotencyKey,
  });
  expect((await local.query(call(now.operations.list, {}, "read"))).result).toEqual([
    { name: "Print order" },
  ]);
  await local.action(call(now.operations.add, { name: "Second order" }, "two"));

  // Turning sync on sends it to the server under the new workspace.
  relay.storage.workspaces.claim({ workspaceId: "new", ownerUserId: "owner", createdAtMs: 2 });
  const handler = createSyncRelayHandler({
    storage: relay.storage,
    datasetHost: server,
    appPublicationLimits: limits,
    resolveActor: (_request, workspaceId) => ({ workspaceId, userId: "owner" }),
  });
  const session = {
    credentials: {
      serverUrl: "https://account.test",
      relayUrl: "https://relay.test",
      token: "owner-token",
      userId: "owner",
      email: "owner@example.test",
    },
    credentialGeneration: 1,
  };
  const unsent = await sendCollectionsUp({
    local,
    workspaceId: "new",
    server: async () => session,
    currentCredentialGeneration: () => 1,
    signal,
    async relayStream(_credentials, path, init) {
      const response = await handler(
        new Request(`https://relay.test${path}`, {
          ...init,
          headers: {
            ...Object.fromEntries(new Headers(init.headers)),
            authorization: "Bearer owner-token",
          },
          ...(init.body instanceof ReadableStream ? { duplex: "half" as const } : {}),
        }),
      );
      const value = path.includes("/imports/")
        ? await response.json()
        : await readDatasetResponse(response, path.split("/").at(-1)!, signal);
      if (!response.ok) throw new Error(`Relay ${response.status}: ${JSON.stringify(value)}`);
      return value;
    },
  });
  expect([...unsent.values()]).toEqual([]);
  const sent = await server.invoke(
    { ...actor, workspaceId: "new" },
    {
      workspaceId: "new",
      ...call(now.operations.list, {}, "after"),
      access: { kind: "data" },
    },
  );
  expect(sent.result).toEqual([{ name: "Print order" }, { name: "Second order" }]);
  // The old Collection is unchanged, and so are its files.
  expect((await server.replicaCapture(actor, scope)).head.revision).toBe(2);
  expect(await readFile(join(root, "Orders/schema.sql"), "utf8")).toBe(now.schemaSql);
});
