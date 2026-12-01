import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import {
  fixture as relayFixture,
  limits as relayLimits,
} from "../../../../services/sync-relay/src/datasetTestFixture";
import { compileDatasetOperations } from "../../../../services/sync-relay/src/datasetCompiler";
import { createSyncRelayHandler } from "../../../../services/sync-relay/src/server";
import { createDatasetHandler } from "../ipc/datasetIpc";
import { readDatasetResponse } from "../ipc/readDatasetResponse";
import { unguardedCollections } from "../testing/collectionsHolder";
import { createDatasetFixtureCompiler } from "../testing/datasetFixtureCompiler";
import { openedLocalState } from "../testing/preparedLocalState";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import {
  collectionPlace,
  createCollectionsSendUp,
  finishedTransfer,
  sendCollectionsUp,
} from "./collectionMove";
import { createLocalDatasetHost } from "./localDatasetHost";
import { createDatasetAuthorityRouter, createRemoteDatasetData } from "./remoteDataset";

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
 * `changed` hears what this computer's Collections tell the automation runner.
 */
async function collectionOnThisComputer(
  options: {
    relay?(
      path: string,
      init: RequestInit,
      send: (init: RequestInit) => Promise<unknown>,
    ): Promise<unknown>;
    changed?(): void;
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
  const relayHost = await relay.storage.createDatasetHost({
    publicEditRelease: undefined,
    directory: relayDirectory,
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
  const transport = async (_credentials: unknown, path: string, init: RequestInit) => {
    const response = await handler(
      new Request(`https://relay.test${path}`, {
        ...init,
        ...(init.body instanceof ReadableStream ? { duplex: "half" as const } : {}),
      }),
    );
    const value = path.includes("/imports/")
      ? await response.json()
      : await readDatasetResponse(response, path.split("/").at(-1)!, controller.signal);
    if (!response.ok) throw Error(`Relay ${response.status}: ${JSON.stringify(value)}`);
    return value;
  };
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
  const authorized =
    (user: string) => async (credentials: { token: string }, path: string, init: RequestInit) =>
      transport(credentials, path, {
        ...init,
        headers: {
          ...Object.fromEntries(new Headers(init.headers)),
          authorization: `Bearer ${user}-token`,
        },
      });
  const relayStream = (credentials: { token: string }, path: string, init: RequestInit) => {
    const send = (next: RequestInit) => authorized("owner")(credentials, path, next);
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
    relayJson: authorized("owner"),
  });
  const teammate = createRemoteDatasetData({
    workspaceId: "w",
    shareId: "team",
    credentials: credentials("teammate"),
    ...session,
    relayJson: authorized("teammate"),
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
  return {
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
    sendUp: () =>
      sendCollectionsUp({ local, ...move, server: async () => move, signal: controller.signal }),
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

it("sends a Collection this computer keeps to the workspace's server once, with its records", async () => {
  const imports: string[] = [];
  const { owner, invoke, sendUp, transferStatus, controller } = await collectionOnThisComputer({
    relay(path, init, send) {
      if (path.includes("/imports/")) imports.push(`${init.method} ${path}`);
      return send(init);
    },
  });
  expect(await sendUp()).toEqual(new Map());
  expect(transferStatus(id(1))?.state).toBe("imported");
  expect(await owner.invoke(invoke(id(5), "owner-list"))).toMatchObject({
    result: [{ name: "Owner" }],
  });
  const sent = imports.length;
  expect(sent).toBeGreaterThan(0);

  expect(await sendUp()).toEqual(new Map());
  expect(imports).toHaveLength(sent);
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

it("a read of a Collection still going up waits for it, and one that didn't arrive goes again", async () => {
  let down = true;
  const reports: Array<Map<string, unknown>> = [];
  const { owner, invoke, sendUpOnOpen, transferStatus, controller } =
    await collectionOnThisComputer({
      relay(_path, init, send) {
        if (down) throw Error("The server stopped answering.");
        return send(init);
      },
    });
  const sendUp = sendUpOnOpen((unsent) => reports.push(unsent));
  sendUp.start();
  await expect(sendUp.sent(id(1), controller.signal)).rejects.toThrow("relay.test");
  expect(reports.map((unsent) => [...unsent.keys()])).toEqual([[id(1)], [id(1)]]);
  // Another Collection, which this computer never kept, doesn't wait.
  await expect(sendUp.sent(id(9), controller.signal)).resolves.toBeUndefined();

  down = false;
  await expect(sendUp.sent(id(1), controller.signal)).resolves.toBeUndefined();
  expect(transferStatus(id(1))?.state).toBe("imported");
  expect(reports.at(-1)).toEqual(new Map());
  expect(await owner.invoke(invoke(id(5), "owner-list"))).toMatchObject({
    result: [{ name: "Owner" }],
  });
  controller.abort();
});
