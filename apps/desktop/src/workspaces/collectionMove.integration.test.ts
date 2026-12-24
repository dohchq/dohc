import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import {
  fixture as relayFixture,
  limits as relayLimits,
} from "../../../../services/sync-relay/src/datasetTestFixture";
import { compileDatasetOperations } from "../../../../services/sync-relay/src/datasetCompiler";
import { createSyncRelayHandler } from "../../../../services/sync-relay/src/server";
import { workspaceUsageBytes } from "../../../../services/sync-relay/src/storage/workspaces";
import { createDatasetHandler } from "../ipc/datasetIpc";
import { unguardedCollections } from "../testing/collectionsHolder";
import { createDatasetFixtureCompiler } from "../testing/datasetFixtureCompiler";
import { openedLocalState } from "../testing/preparedLocalState";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import {
  collectionPlace,
  createCollectionsSendUp,
  finishedTransfer,
  collectionOnAnotherServer,
  sendCollectionsUp,
} from "./collectionMove";
import { createLocalDatasetHost } from "./localDatasetHost";
import { createRelayShareJson } from "./relayShareJson";
import type { RelayShareCredentials } from "./relayShareResponses";
import { createDatasetAuthorityRouter, createRemoteDatasetData } from "./remoteDataset";
import { keepRetryAfter, retryAfterMs } from "./retryAfter";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const definition: DatasetDefinition = {
  formatVersion: 1,
  datasetId: id(1),
  name: "Items",
  schemaPath: "items/schema.sql",
  operationsPath: "items/operations.js",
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
      operationId: id(5),
      name: "list",
      label: "List items",
      tableId: id(2),
      kind: "read",
      access: "link",
      readOnly: true,
      fieldIds: [id(3), id(4)],
    },
    {
      operationId: id(6),
      name: "add",
      label: "Add item",
      tableId: id(2),
      kind: "create",
      access: "link",
      readOnly: false,
      fieldIds: [id(4)],
    },
  ],
};
const sources = new Map([
  ["items/dataset.json", JSON.stringify(definition)],
  [definition.schemaPath, "CREATE TABLE items(id TEXT PRIMARY KEY NOT NULL,name TEXT NOT NULL);"],
  [
    definition.operationsPath,
    `globalThis.operations={
  list(ctx){return ctx.db.query('SELECT name FROM items ORDER BY name');},
  add(ctx,input){ctx.db.execute('INSERT INTO items VALUES(?,?)',[ctx.requestId,input.name]);return {name:input.name};}
};`,
  ],
]);
const roots: string[] = [],
  hosts: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0).reverse()) await host.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/**
 * The owner's Collection on this computer, with one record, and the owner's server with the folder shared with a teammate who accepted it.
 * `relay` sees each request of the owner's move before it is sent. `restart` closes this computer's Collections and opens them again.
 * `changed` hears what this computer's Collections tell the automation runner. `serverLimitBytes`: what the server stores for the folder.
 */
async function collectionOnThisComputer(
  options: {
    relay?(
      path: string,
      init: RequestInit,
      send: (init: RequestInit) => Promise<unknown>,
    ): Promise<unknown>;
    changed?(): void;
    serverLimitBytes?: number;
  } = {},
) {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "dohc-collection-move-"));
  roots.push(workspaceRoot);
  await openedLocalState({ workspaceId: "w", rootPath: workspaceRoot });
  const open = async () => {
    const host = await createLocalDatasetHost({
      workspaceId: "w",
      workspaceRoot,
      capacityBytes: 1024 * 1024,
      localPersonId: () => "person-local",
      compile: createDatasetFixtureCompiler(),
      holder: unguardedCollections,
      onDatasetsChanged: () => options.changed?.(),
    });
    hosts.push(host);
    return host;
  };
  let local = await open();
  const restart = async () => {
    hosts.splice(hosts.indexOf(local), 1);
    await local.close();
    local = await open();
  };
  const adapter = sourceCaptureAdapter(sources);
  const prepared = await local.prepare({ descriptorPath: "items/dataset.json", adapter });
  const approved = await local.approve({
    preparationId: prepared.preparationId,
    revisionSha256: prepared.revision.revisionSha256,
  });
  const pinned = { revision: approved.revision, revisionSha256: approved.revisionSha256 };

  const relay = relayFixture(),
    relayDirectory = await mkdtemp(join(tmpdir(), "dohc-collection-move-relay-"));
  roots.push(relayDirectory);
  relay.storage.createShare({
    share: {
      shareId: "team",
      workspaceId: "w",
      granterUserId: "owner",
      selectorJson: JSON.stringify({ paths: ["items"], versionId: null }),
      createdAtMs: 1,
    },
    grant: {
      grantId: "team-grant",
      shareId: "team",
      principalKind: "user",
      principalUserId: "teammate",
      principalEmail: null,
      access: "edit",
      generation: 1,
      status: "active",
      createdAtMs: 1,
      revokedAtMs: null,
      parentGrantId: null,
    },
  });
  if (options.serverLimitBytes)
    Object.assign(relay.storage.options, { workspaceQuotaBytes: options.serverLimitBytes });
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
  hosts.push(relayHost);
  const handler = createSyncRelayHandler({
    storage: relay.storage,
    datasetHost: relayHost,
    appPublicationLimits: relayLimits,
    resolveActor(request, workspaceId) {
      const userId = { "Bearer owner-token": "owner", "Bearer teammate-token": "teammate" }[
        request.headers.get("authorization") ?? ""
      ];
      if (!userId) throw Error("credentials");
      return { workspaceId, userId };
    },
  });
  const controller = new AbortController();
  const relayJson = createRelayShareJson({
    fetch: async (url, init) =>
      handler(
        new Request(url, {
          method: init?.method,
          headers: init?.headers,
          body: init?.body,
          signal: init?.signal,
          ...(init?.body instanceof ReadableStream ? { duplex: "half" as const } : {}),
        }),
      ),
    unauthorized: async () => false,
    sessionEnded: () => false,
  });
  const credentials = (user: string) => ({
    serverUrl: "https://account.test",
    relayUrl: "https://relay.test",
    token: `${user}-token`,
    userId: user,
    email: `${user}@example.test`,
  });
  const session = {
    credentialGeneration: 1,
    currentCredentialGeneration: () => 1,
    signal: controller.signal,
    assertCurrent() {},
  };
  const relayStream = (session: RelayShareCredentials, path: string, init: RequestInit) => {
    const send = (next: RequestInit) => relayJson(session, path, next);
    return options.relay ? options.relay(path, init, send) : send(init);
  };
  const move = {
    workspaceId: "w",
    credentials: credentials("owner"),
    credentialGeneration: 1,
    currentCredentialGeneration: () => 1,
    relayStream,
  };
  const finished = (datasetId: string) =>
    finishedTransfer({
      local,
      datasetId,
      ...move,
      server: async () => move,
      signal: controller.signal,
    });
  const data = (status = finished) =>
    createDatasetAuthorityRouter(local, {
      status,
      marker: (datasetId) => local.transferStatus(datasetId),
      async remote(origin) {
        expect(origin).toBe("https://relay.test");
        return owner;
      },
    });
  const owner = createRemoteDatasetData({
    workspaceId: "w",
    credentials: credentials("owner"),
    ...session,
    relayJson,
  });
  const teammate = createRemoteDatasetData({
    workspaceId: "w",
    shareId: "team",
    credentials: credentials("teammate"),
    ...session,
    relayJson,
  });
  const workspace = { workspaceId: "w" };
  const collection = createDatasetHandler({
    async withWorkspaceOperation(_caller: string, workspaceId, work) {
      if (workspaceId !== "w") throw Error("wrong workspace");
      return work({ workspace, signal: controller.signal, assertCurrent() {} });
    },
    hostForWorkspace: async () => local,
    dataForWorkspace: async () => data(),
    collectionPlace: async (_workspace, datasetId) => collectionPlace(await finished(datasetId)),
    flushSourceCapture: async () => ({ heldFiles: [], deferredWrites: [] }),
    withAdapter: async (_workspace, work) => work(adapter),
    createSources: async () => {
      throw Error("Nothing creates sources here.");
    },
  });
  const address = { workspaceId: "w", datasetPath: "items/dataset.json", expectedDatasetId: id(1) };
  const invoke = (operationId: string, idempotencyKey: string, input = {}) => ({
    datasetId: id(1),
    ...pinned,
    operationId,
    idempotencyKey,
    input,
  });
  const ownerInvoke = (operationId: string, idempotencyKey: string, input = {}) =>
    collection("window", {
      ...address,
      action: "invoke",
      ...pinned,
      operationId,
      idempotencyKey,
      input,
    });
  await ownerInvoke(id(6), "owner-before", { name: "Owner" });
  const setGrant = {
    ...address,
    action: "setGrant",
    grantId: "team-grant",
    grant: { ...pinned, operationIds: [id(6)], discover: true },
  };
  /** Another Collection on this computer, with one record. */
  const addCollection = async (n: number) => {
    const datasetId = id(n * 100),
      folder = `items-${n}`,
      next: DatasetDefinition = {
        ...definition,
        datasetId,
        name: `Items ${n}`,
        schemaPath: `${folder}/schema.sql`,
        operationsPath: `${folder}/operations.js`,
      };
    const prepared = await local.prepare({
      descriptorPath: `${folder}/dataset.json`,
      adapter: sourceCaptureAdapter(
        new Map([
          [`${folder}/dataset.json`, JSON.stringify(next)],
          [next.schemaPath, sources.get(definition.schemaPath)!],
          [next.operationsPath, sources.get(definition.operationsPath)!],
        ]),
      ),
    });
    const approved = await local.approve({
      preparationId: prepared.preparationId,
      revisionSha256: prepared.revision.revisionSha256,
    });
    const at = {
      datasetId,
      revision: approved.revision,
      revisionSha256: approved.revisionSha256,
    };
    await local.invoke({
      ...at,
      operationId: id(6),
      idempotencyKey: "add",
      input: { name: `Item ${n}` },
    });
    return at;
  };
  return {
    addCollection,
    relayStorage: relay.storage,
    collection,
    teammate,
    address,
    invoke,
    ownerInvoke,
    setGrant,
    restart,
    controller,
    transferStatus: (datasetId: string) => local.transferStatus(datasetId),
    owner,
    relayHost,
    local: () => local,
    sendUp: (setup: Pick<Parameters<typeof sendCollectionsUp>[0], "retry"> = {}) =>
      sendCollectionsUp({
        local,
        ...move,
        server: async () => move,
        signal: controller.signal,
        ...setup,
      }),
    sendUpOnOpen: (reported: (unsent: Map<string, unknown>) => void) =>
      createCollectionsSendUp({
        open: async () => local,
        session: () => ({ ...move, server: async () => move, signal: controller.signal }),
        reported,
      }),
  };
}

it("gives a teammate access to a Collection once it has gone up to the server, and not before", async () => {
  const {
    collection,
    teammate,
    address,
    invoke,
    ownerInvoke,
    setGrant,
    sendUp,
    controller,
    transferStatus,
  } = await collectionOnThisComputer();

  expect(await collection("window", { ...address, action: "permissions" })).toMatchObject({
    kind: "permissions",
    place: { kind: "here" },
  });
  expect(await ownerInvoke(id(5), "owner-local-read")).toMatchObject({
    kind: "invoked",
    place: { kind: "here" },
  });
  expect(await collection("window", { ...address, action: "history", limit: 1 })).toMatchObject({
    kind: "history",
    place: { kind: "here" },
  });
  await expect(collection("window", setGrant)).rejects.toThrow(
    "Sync this workspace with a server before giving a person access.",
  );
  expect(transferStatus(id(1))).toBeNull();
  await expect(
    teammate.invoke(invoke(id(6), "teammate-before", { name: "Too early" })),
  ).rejects.toThrow();

  expect(await sendUp()).toEqual(new Map());
  await expect(collection("window", setGrant)).resolves.toEqual({ kind: "grant-updated" });
  expect(transferStatus(id(1))?.state).toBe("imported");
  expect(await collection("window", { ...address, action: "permissions" })).toMatchObject({
    kind: "permissions",
    permissions: [{ kind: "data", current: true, metadata: { operationIds: [id(6)] } }],
    place: { kind: "server", host: "relay.test" },
  });
  await expect(
    teammate.invoke(invoke(id(6), "teammate-add", { name: "Teammate" })),
  ).resolves.toMatchObject({ result: { name: "Teammate" } });
  await expect(teammate.invoke(invoke(id(5), "teammate-list"))).rejects.toThrow();
  expect(await ownerInvoke(id(5), "owner-list")).toMatchObject({
    result: [{ name: "Owner" }, { name: "Teammate" }],
    place: { kind: "server", host: "relay.test" },
  });

  await expect(
    collection("window", {
      ...setGrant,
      grant: { ...setGrant.grant, operationIds: [id(5), id(6)] },
    }),
  ).resolves.toEqual({ kind: "grant-updated" });
  await expect(teammate.invoke(invoke(id(5), "teammate-list-allowed"))).resolves.toMatchObject({
    result: [{ name: "Owner" }, { name: "Teammate" }],
  });
  const serverWrite = await ownerInvoke(id(6), "owner-server-add", { name: "ServerRow" });
  expect(serverWrite).toMatchObject({
    kind: "invoked",
    place: { kind: "server", host: "relay.test" },
  });
  expect(serverWrite).not.toHaveProperty("copy");
  expect(await collection("window", { ...address, action: "history", limit: 1 })).toMatchObject({
    kind: "history",
    headRevision: (serverWrite as { revision: number }).revision,
    place: { kind: "server", host: "relay.test" },
  });
  controller.abort();
});

const stopped =
  "This Collection did not finish moving to relay.test. Its records are kept on this computer.";

it.each([
  [
    "after the server kept it, before its answer arrived",
    (init: RequestInit, send: (init: RequestInit) => Promise<unknown>) => send(init),
  ],
])("finishes a move that stopped %s on the next read after a restart", async (_when, upload) => {
  let down = false,
    uploads = 0;
  const {
    collection,
    teammate,
    address,
    invoke,
    ownerInvoke,
    setGrant,
    sendUp,
    restart,
    controller,
    transferStatus,
  } = await collectionOnThisComputer({
    async relay(path, init, send) {
      if (down) throw Error("The server stopped answering.");
      if (init.method !== "POST" || !path.includes("/imports/") || uploads++) return send(init);
      down = true;
      await upload(init, send).catch(() => undefined);
      throw Error("The server stopped answering.");
    },
  });
  expect(String((await sendUp()).get(id(1)))).toContain(stopped);
  expect(transferStatus(id(1))?.state).toBe("ready");

  await restart();
  await expect(collection("window", { ...address, action: "permissions" })).rejects.toThrow(
    stopped,
  );
  await expect(ownerInvoke(id(6), "owner-while-moving", { name: "Too late" })).rejects.toThrow(
    stopped,
  );
  expect(transferStatus(id(1))?.state).toBe("ready");

  down = false;
  expect(await collection("window", { ...address, action: "permissions" })).toMatchObject({
    kind: "permissions",
    place: { kind: "server", host: "relay.test" },
  });
  expect(transferStatus(id(1))?.state).toBe("imported");
  expect(await ownerInvoke(id(5), "owner-list")).toMatchObject({ result: [{ name: "Owner" }] });
  await expect(collection("window", setGrant)).resolves.toEqual({ kind: "grant-updated" });
  await expect(
    teammate.invoke(invoke(id(6), "teammate-add", { name: "Teammate" })),
  ).resolves.toMatchObject({ result: { name: "Teammate" } });
  expect(await ownerInvoke(id(5), "owner-list-after")).toMatchObject({
    result: [{ name: "Owner" }, { name: "Teammate" }],
  });
  controller.abort();
});

it("reports a Collection the server already has, and overwrites neither copy", async () => {
  const { owner, invoke, sendUp, relayHost, transferStatus, controller } =
    await collectionOnThisComputer();
  const schemaSql = sources.get(definition.schemaPath)!,
    operationSource = sources.get(definition.operationsPath)!;
  await relayHost.activate(
    { kind: "named", workspaceId: "w", userId: "owner" },
    {
      workspaceId: "w",
      revision: describeDatasetRevision({ definition, revision: 1, schemaSql, operationSource }),
      schemaSql,
      operationSource,
    },
  );

  const unsent = await sendUp();
  expect([...unsent.keys()]).toEqual([id(1)]);
  expect(String((unsent.get(id(1)) as Error).message)).toContain("relay.test");
  expect(await owner.invoke(invoke(id(5), "server-list"))).toMatchObject({ result: [] });
  // This computer keeps the Collection's records, ready to send once the person sorts it out.
  expect(transferStatus(id(1))?.state).toBe("ready");
  controller.abort();
});

it("says how much a server can store when one Collection is larger than that", async () => {
  const f = await collectionOnThisComputer({ serverLimitBytes: 4096 });
  expect(String((await f.sendUp()).get(id(1)))).toContain(
    "relay.test refused it: This Collection is larger than the 4096 bytes this host can store.",
  );
  expect(f.transferStatus(id(1))?.state).toBe("ready");
  f.controller.abort();
});

it("sends the Collections a full server refused on the next try, and none of them twice", async () => {
  const f = await collectionOnThisComputer();
  const added = [await f.addCollection(2), await f.addCollection(3), await f.addCollection(4)];
  const ids = [id(1), ...added.map((at) => at.datasetId)];
  /** The bytes the server counts for each Collection it has. */
  const onServer = () =>
    new Map(
      f.relayStorage.db
        .prepare("SELECT dataset_id,storage_bytes FROM sync_relay_dataset_usage")
        .all()
        .map((row) => [String(row.dataset_id), Number(row.storage_bytes)]),
    );
  const empty = workspaceUsageBytes(f.relayStorage, "w");
  const used = () => workspaceUsageBytes(f.relayStorage, "w") - empty;
  const total = (sizes: Map<string, number>) => [...sizes.values()].reduce((sum, n) => sum + n, 0);
  const { workspaceQuotaBytes } = f.relayStorage.options;
  // Room for some of the four.
  Object.assign(f.relayStorage.options, { workspaceQuotaBytes: empty + 100 * 1024 });
  const unsent = await f.sendUp();
  const arrived = onServer();
  expect(arrived.size).toBeGreaterThan(0);
  expect(arrived.size).toBeLessThan(ids.length);
  expect([...arrived.keys(), ...unsent.keys()].sort()).toEqual([...ids].sort());
  expect(used()).toBe(total(arrived));
  for (const error of unsent.values()) {
    expect(String(error)).toContain(
      "Its records are kept on this computer. relay.test refused it: workspace storage quota exceeded",
    );
    expect(String(error)).toContain(`exceed quota ${empty + 100 * 1024}`);
  }

  Object.assign(f.relayStorage.options, { workspaceQuotaBytes });
  expect(await f.sendUp()).toEqual(new Map());
  const all = onServer();
  expect([...all.keys()].sort()).toEqual([...ids].sort());
  expect(all).toEqual(new Map([...all, ...arrived]));
  expect(used()).toBe(total(all));
  for (const datasetId of ids) expect(f.transferStatus(datasetId)?.state).toBe("imported");
  for (const [index, at] of added.entries())
    expect(
      await f.owner.invoke({
        ...at,
        operationId: id(5),
        idempotencyKey: `list-${index}`,
        input: {},
      }),
    ).toMatchObject({ result: [{ name: `Item ${index + 2}` }] });
  f.controller.abort();
});

describe("sync setup's send", () => {
  const importing = (path: string, init: RequestInit) =>
    init.method === "POST" && path.includes("/imports/");
  const refused = (status: number) => Object.assign(Error(`refused ${status}`), { status });
  /** The tries of sync setup without their waits. */
  const retry = (tries = 3) => ({
    assertCurrent: async () => {},
    async run<Result>(request: () => Promise<Result>): Promise<Result> {
      for (let left = tries; ;) {
        try {
          return await request();
        } catch (error) {
          if (--left === 0) throw error;
        }
      }
    },
  });

  it.each([
    ["refuses it as too many requests", false, refused(429)],
    ["fails", false, refused(500)],
    ["keeps it, but its answer and the check after it are lost", true, new TypeError("terminated")],
  ])("moves a Collection once when the server first %s", async (_what, arrives, failure) => {
    const uploads: string[] = [];
    let lost = false;
    const { sendUp, transferStatus, owner, ownerInvoke, controller } =
      await collectionOnThisComputer({
        async relay(path, init, send) {
          if (lost && init.method === "GET") {
            lost = false;
            throw failure;
          }
          if (!importing(path, init)) return send(init);
          uploads.push(path);
          if (uploads.length > 1) return send(init);
          lost = true;
          if (arrives) await send(init);
          throw failure;
        },
      });
    expect(await sendUp({ retry: retry() })).toEqual(new Map());
    expect(transferStatus(id(1))?.state).toBe("imported");
    // Every try carries the same transfer, so the server can only keep it once.
    expect(new Set(uploads).size).toBe(1);
    expect(uploads).toHaveLength(arrives ? 1 : 2);
    expect((await owner.list({ limit: 50 })).datasets.map((list) => list.datasetId)).toEqual([
      id(1),
    ]);
    expect(await ownerInvoke(id(5), "owner-list")).toMatchObject({ result: [{ name: "Owner" }] });
    controller.abort();
  });

  it.each([
    ["its answer is lost", new TypeError("terminated"), 429],
    ["it fails for a moment", refused(503), 429],
    ["it is full for good", refused(413), 413],
  ])("keeps the longest wait a server asks for when %s", async (_what, failure, status) => {
    let sent = false;
    const { sendUp, controller } = await collectionOnThisComputer({
      async relay(path, init, send) {
        if (sent && init.method === "GET")
          throw keepRetryAfter(
            refused(429),
            new Response(null, { headers: { "retry-after": "120" } }),
          );
        if (!importing(path, init)) return send(init);
        sent = true;
        throw failure;
      },
    });
    const error = (await sendUp({ retry: retry(1) })).get(id(1));
    expect(error).toMatchObject({ cause: { status } });
    expect(retryAfterMs((error as Error).cause)).toBe(status === 429 ? 120_000 : undefined);
    controller.abort();
  });

  it("stops at the first Collection it can't move, and the background send still tries every one", async () => {
    let down = true;
    const { addCollection, sendUp, transferStatus, controller } = await collectionOnThisComputer({
      async relay(path, init, send) {
        if (down && importing(path, init) && path.includes(id(1))) throw refused(503);
        return send(init);
      },
    });
    await addCollection(2);
    expect([...(await sendUp({ retry: retry(2) })).keys()]).toEqual([id(1)]);
    expect(transferStatus(id(1))?.state).toBe("ready");
    expect(transferStatus(id(200))).toBeNull();

    expect([...(await sendUp()).keys()]).toEqual([id(1)]);
    expect(transferStatus(id(200))?.state).toBe("imported");
    down = false;
    expect(await sendUp({ retry: retry() })).toEqual(new Map());
    controller.abort();
  });

  it("finds a Collection that already started moving to another server", async () => {
    const { sendUp, local, controller } = await collectionOnThisComputer({
      async relay(path, init, send) {
        if (importing(path, init)) throw refused(503);
        return send(init);
      },
    });
    expect(collectionOnAnotherServer(local(), "https://other.test/")).toBeNull();
    await sendUp({ retry: retry(1) });
    expect(collectionOnAnotherServer(local(), "https://relay.test/")).toBeNull();
    expect(collectionOnAnotherServer(local(), "https://other.test/")).toEqual({
      datasetId: id(1),
      host: "relay.test",
    });
    controller.abort();
  });
});
