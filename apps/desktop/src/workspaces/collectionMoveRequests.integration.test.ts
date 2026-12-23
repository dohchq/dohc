import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { createAutomationFormulaEvaluator } from "@dohc/automation-executor/automation-evaluator-host";
import { createAutomationRunStore } from "@dohc/automation-executor/automation-run-store";
import {
  CollectionAutomations,
  type CollectionAutomationsOptions,
} from "@dohc/automation-executor/collection-automations";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import {
  fixture as relayFixture,
  limits as relayLimits,
} from "../../../../services/sync-relay/src/datasetTestFixture";
import { compileDatasetOperations } from "../../../../services/sync-relay/src/datasetCompiler";
import { createSyncRelayHandler } from "../../../../services/sync-relay/src/server";
import { readServerDataset } from "../automations/serverDataset";
import { unguardedCollections } from "../testing/collectionsHolder";
import { createDatasetFixtureCompiler } from "../testing/datasetFixtureCompiler";
import { openedLocalState, preparedAutomationStoreFolder } from "../testing/preparedLocalState";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import { sendCollectionsUp } from "./collectionMove";
import { createLocalDatasetHost, type LocalDatasetHost } from "./localDatasetHost";
import { createRelayShareJson } from "./relayShareJson";
import { createRemoteDatasetData } from "./remoteDataset";

// What turning on sync asks of the server while every list is on screen: the
// real move, automation runner and server, with each list on screen reading
// again whenever main tells the windows to, as its page does.

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const LIST = id(5);
const schemaSql = "CREATE TABLE items(id TEXT PRIMARY KEY NOT NULL,name TEXT NOT NULL);";
const operationSource = `globalThis.operations={
  list(ctx){return ctx.db.query('SELECT name FROM items ORDER BY name');}
};`;
const folderOf = (n: number) => `list-${n}`;
const definitionOf = (n: number): DatasetDefinition => ({
  formatVersion: 1,
  datasetId: id(n * 100),
  name: `List ${n}`,
  schemaPath: `${folderOf(n)}/schema.sql`,
  operationsPath: `${folderOf(n)}/operations.js`,
  tables: [
    {
      tableId: id(2),
      name: "Items",
      sqlName: "items",
      primaryKey: "id",
      fields: [
        { fieldId: id(3), name: "ID", sqlColumn: "id", type: "text", required: true, unique: true },
        {
          fieldId: id(4),
          name: "Name",
          sqlColumn: "name",
          type: "text",
          required: true,
          unique: false,
        },
      ],
    },
  ],
  operations: [
    {
      operationId: LIST,
      name: "list",
      label: "List items",
      tableId: id(2),
      kind: "read",
      access: "link",
      readOnly: true,
      fieldIds: [id(3), id(4)],
    },
  ],
});

const roots: string[] = [];
const closing: Array<() => Promise<unknown>> = [];
const evaluator = createAutomationFormulaEvaluator();
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
afterAll(() => evaluator.close());

async function homeWithLists(count: number) {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "dohc-move-requests-"));
  const relayDirectory = await mkdtemp(join(tmpdir(), "dohc-move-requests-relay-"));
  roots.push(workspaceRoot, relayDirectory);
  await openedLocalState({ workspaceId: "w", rootPath: workspaceRoot });
  const lists = Array.from({ length: count }, (_, index) => {
    const definition = definitionOf(index + 1);
    return { folder: folderOf(index + 1), definition, datasetId: definition.datasetId };
  });
  const sources = new Map(
    lists.flatMap(({ folder, definition }) => [
      [`${folder}/dataset.json`, JSON.stringify(definition)] as const,
      [definition.schemaPath, schemaSql] as const,
      [definition.operationsPath, operationSource] as const,
      [`${folder}/automations.yaml`, "version: 1\nautomations: []\n"] as const,
    ]),
  );

  const relay = relayFixture();
  const relayHost = await relay.storage.createDatasetHost({
    publicEditRelease: undefined,
    directory: relayDirectory,
    blobDirectory: join(relayDirectory, "blobs"),
    limits: relayLimits,
    compileOperations: compileDatasetOperations,
    onShutdownError(error) {
      throw error;
    },
  });
  closing.push(() => relayHost.close());
  const handler = createSyncRelayHandler({
    storage: relay.storage,
    datasetHost: relayHost,
    appPublicationLimits: relayLimits,
    resolveActor: (_request, workspaceId) => ({ workspaceId, userId: "owner" }),
  });
  const requests: string[] = [];
  const relayJson = createRelayShareJson({
    fetch: async (url, init) => {
      const request = new Request(url, {
        method: init?.method,
        headers: init?.headers,
        body: init?.body,
        signal: init?.signal,
        ...(init?.body instanceof ReadableStream ? { duplex: "half" as const } : {}),
      });
      const { pathname } = new URL(request.url);
      requests.push(`${request.method} ${pathname.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gu, ":id")}`);
      return handler(request);
    },
    unauthorized: async () => false,
    sessionEnded: () => false,
  });
  const credentials = {
    serverUrl: "https://account.test",
    relayUrl: "https://relay.test",
    token: "owner-token",
    userId: "owner",
    email: "owner@example.test",
  };
  const controller = new AbortController();
  const session = {
    credentials,
    credentialGeneration: 1,
    currentCredentialGeneration: () => 1,
    signal: controller.signal,
  };
  const server = createRemoteDatasetData({
    workspaceId: "w",
    ...session,
    assertCurrent() {},
    relayJson,
  });

  let local: LocalDatasetHost | undefined;
  const failures: unknown[] = [];
  const reads = new Set<Promise<unknown>>();
  const read = (work: Promise<unknown> | undefined) => {
    if (!work) return;
    const settled = work.catch((error: unknown) => failures.push(error));
    reads.add(settled);
    void settled.finally(() => reads.delete(settled));
  };
  const onServer = (datasetId: string) => local?.transferStatus(datasetId)?.state === "imported";
  /** What each list's page last heard of its automations: on the server, or not. */
  const shown = new Map<string, boolean>();
  const announced = { automations: 0, runs: 0 };
  const windows = {
    // useDatasetAutomations finds the list's folder, and useCollectionAutomations lists its automations.
    automationsChanged() {
      announced.automations += 1;
      for (const { datasetId, folder } of lists) {
        read(executor.datasetCollection(datasetId));
        read(
          executor
            .automationsIn(folder)
            .then((file) => shown.set(datasetId, file.status === "read" && "onServer" in file)),
        );
      }
    },
    // ConnectedTransactionalCollection reads the list's records and its change marks again.
    runsChanged() {
      announced.runs += 1;
      for (const { datasetId } of lists)
        if (onServer(datasetId)) read(server.history({ datasetId, limit: 50 }));
    },
  };

  const missing = () => Promise.reject(new Error("Nothing here asks for this."));
  const engine = {
    listCollections: async () => ({ collections: [] }),
    claimNextAutomation: async () => null,
    listAutomationClaims: async () => ({ claims: [], nextBefore: null }),
    listAutomationFailures: async () => ({ failures: [], next: null }),
    subscribeAutomation: async () => undefined,
    releaseAutomationGroups: async () => ({
      watchedGeneration: 0,
      handover: { floorMs: 0, automations: [] },
    }),
    watchAutomationGroups: async () => ({ needsHandover: false }),
    pruneAutomationHistory: async () => ({ pruned: 0, more: false }),
  } as unknown as Parameters<Parameters<CollectionAutomationsOptions["withEngine"]>[0]>[0];
  const executor = new CollectionAutomations({
    withEngine: async (work) => work(engine),
    withRecordWrites: missing,
    withUndoWrites: missing,
    readText: async (path) => {
      const text = sources.get(path);
      return text === undefined ? null : { text, truncated: false, contentHash: path };
    },
    writeText: async () => ({ status: "conflict" }),
    pathExists: async (path) => sources.has(path),
    roster: async () => ({ kind: "owner", ownerUserId: "owner", grants: [] }),
    cachedRoster: async () => ({ kind: "owner", ownerUserId: "owner", grants: [] }),
    evaluator: evaluator.forWorkspace("w"),
    store: createAutomationRunStore(preparedAutomationStoreFolder(workspaceRoot)),
    chat: {
      hasMessage: async () => false,
      directory: missing,
      write: missing,
    },
    groupHost: async () => null,
    groupRelayRecord: async () => ({ generation: 0, handover: null }),
    reachRelayRecord: async () => ({ generation: 0, reach: null, everShared: false }),
    requestHost: async () => undefined,
    groupMessagesSkipped: async () => undefined,
    readMessageBody: missing,
    postNotice: async () => undefined,
    onRunsChanged: () => windows.runsChanged(),
    onAutomationsChanged: () => windows.automationsChanged(),
    reportFailure: async () => undefined,
    withdrawFailure: async () => undefined,
    onSwitchedOff: () => undefined,
    onHoldsChanged: () => undefined,
    personName: (userId) => userId,
    mayRetryPress: async () => false,
    onPressSettled: () => undefined,
    onPressWaiting: () => undefined,
    onError: (_context, error) => failures.push(error),
    withDatasetHost: async (work) => (local ? work(local.automations) : null),
    serverDataset: async (datasetId) =>
      onServer(datasetId)
        ? readServerDataset("w", datasetId, server, async () => ({
            status: 200,
            body: await relayJson(credentials, "/sync/w/automation-host", { method: "GET" }),
          }))
        : null,
  });
  closing.push(() => executor.dispose());

  local = await createLocalDatasetHost({
    workspaceId: "w",
    workspaceRoot,
    capacityBytes: 1024 * 1024,
    localPersonId: () => "person-local",
    compile: createDatasetFixtureCompiler(),
    holder: unguardedCollections,
    onDatasetsChanged: (change) => executor.datasetsChanged(change),
  });
  const host = local;
  closing.push(() => host.close());
  for (const { folder } of lists) {
    const prepared = await host.prepare({
      descriptorPath: `${folder}/dataset.json`,
      adapter: sourceCaptureAdapter(sources),
    });
    await host.approve({
      preparationId: prepared.preparationId,
      revisionSha256: prepared.revision.revisionSha256,
    });
  }
  await executor.open();
  /** Until every read the windows started, and any it leads to, has answered. */
  const quiet = async () => {
    for (let still = 0; still < 5; still += 1) {
      if (reads.size > 0) still = 0;
      await Promise.all(reads);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  await quiet();
  requests.length = 0;
  announced.automations = announced.runs = 0;

  return {
    requests,
    announced,
    failures,
    shown,
    lists,
    executor,
    sendUp: async (stream: typeof relayJson = relayJson) => {
      const unsent = await sendCollectionsUp({
        local: host,
        workspaceId: "w",
        server: async () => session,
        currentCredentialGeneration: () => 1,
        relayStream: stream,
        signal: controller.signal,
        holdAnnouncements: () => executor.holdMoveAnnouncements(),
      });
      // The moves announce once their last index is read.
      await vi.waitFor(() => expect(announced.automations).toBeGreaterThan(0), 30_000);
      await quiet();
      return unsent;
    },
    relayJson,
  };
}

/** What `count` lists on screen asked the server for, from the first one's move until every page was up to date. */
async function moved(count: number) {
  const home = await homeWithLists(count);
  expect(await home.sendUp()).toEqual(new Map());
  const routes: Record<string, number> = {};
  for (const request of home.requests) routes[request] = (routes[request] ?? 0) + 1;
  return { ...home, total: home.requests.length, routes };
}

it("asks the server for each list as many times however many lists move, and shows each one's last change", async () => {
  const few = await moved(4);
  const many = await moved(22);
  expect(many.total / 22).toBeLessThanOrEqual(few.total / 4);
  for (const home of [few, many]) {
    expect(home.failures).toEqual([]);
    expect(home.announced).toEqual({ automations: 1, runs: 1 });
    for (const { datasetId } of home.lists) expect(home.shown.get(datasetId)).toBe(true);
  }
}, 120_000);

it("shows what moved when a later list can't move", async () => {
  const home = await homeWithLists(3);
  const [arrived, stuck] = home.lists.map(({ datasetId }) => datasetId);
  const unsent = await home.sendUp(async (credentials, path, init) => {
    if (path.includes(stuck!)) throw new Error("The connection dropped.");
    return home.relayJson(credentials, path, init);
  });
  expect([...unsent.keys()]).toEqual([stuck]);
  expect(home.announced).toEqual({ automations: 1, runs: 1 });
  expect(home.shown.get(arrived!)).toBe(true);
  expect(home.shown.get(stuck!)).toBe(false);
}, 120_000);

it("announces any other change at once while lists move, and the moves after the last sender", async () => {
  const { executor, announced } = await homeWithLists(1);
  // Looking for a list nobody has waits behind every index already queued, and
  // an announcement follows its index at once.
  const settled = async () => {
    expect(await executor.datasetCollection(id(999))).toMatchObject({ status: "cannot-run" });
    await new Promise((resolve) => setImmediate(resolve));
  };
  const first = executor.holdMoveAnnouncements();
  const second = executor.holdMoveAnnouncements();
  executor.datasetsChanged({ moved: true });
  await settled();
  expect(announced.automations).toBe(0);
  executor.datasetsChanged();
  await settled();
  expect(announced.automations).toBe(1);
  first();
  first();
  await settled();
  expect(announced.automations).toBe(1);
  second();
  await settled();
  expect(announced.automations).toBe(2);
}, 120_000);
