import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nodeLauncher } from "../../../../packages/app-backend-runtime/src/node-launcher";
import type { PersistentCommand } from "../../../../packages/app-backend-runtime/src/persistent-protocol";
import type { AppRuntimeLauncher } from "@dohc/app-backend-runtime";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import {
  fixture as relayFixture,
  limits as relayLimits,
} from "../../../../services/sync-relay/src/datasetTestFixture";
import { compileDatasetOperations } from "../../../../services/sync-relay/src/datasetCompiler";
import { createSyncRelayHandler } from "../../../../services/sync-relay/src/server";
import { createDatasetHandler } from "../ipc/datasetIpc";
import { ipcWireError, namingCollectionMove, waitedForCollectionMove } from "../ipc/errorWords";
import { unguardedCollections } from "../testing/collectionsHolder";
import { id, itemsDefinition } from "../testing/itemsDataset";
import { createDatasetFixtureCompiler } from "../testing/datasetFixtureCompiler";
import { openedLocalState } from "../testing/preparedLocalState";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import { collectionPlace, finishedTransfer, sendCollectionsUp } from "./collectionMove";
import { createLocalDatasetHost } from "./localDatasetHost";
import { createRelayShareJson } from "./relayShareJson";
import { createRelayShareResponses, type RelayShareCredentials } from "./relayShareResponses";
import { createDatasetAuthorityRouter, createRemoteDatasetData } from "./remoteDataset";

const definition = itemsDefinition({ operationsPath: "items/operations.js", access: "link" });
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
 */
async function collectionOnThisComputer(
  options: {
    launch?: AppRuntimeLauncher;
    relay?(
      path: string,
      init: RequestInit,
      send: (init: RequestInit) => Promise<unknown>,
    ): Promise<unknown>;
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
      persistentRuntime: { launch: options.launch },
      holder: unguardedCollections,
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
  const relayJson = createRelayShareJson(
    createRelayShareResponses({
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
    }),
  );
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
  const finished = (datasetId: string, resume = true) =>
    finishedTransfer({
      local,
      datasetId,
      resume,
      ...move,
      server: async () => move,
      signal: controller.signal,
    });
  const data = () =>
    createDatasetAuthorityRouter(local, {
      status: finished,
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
  };
  return {
    addCollection,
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
    sendUp: (setup: Pick<Parameters<typeof sendCollectionsUp>[0], "retry"> = {}) =>
      sendCollectionsUp({
        local,
        ...move,
        server: async () => move,
        signal: controller.signal,
        ...setup,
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

it("finishes a move that stopped after the server kept it, before its answer arrived, on the next read after a restart", async () => {
  let down = false,
    uploads = 0;
  const { collection, address, ownerInvoke, sendUp, restart, controller, transferStatus } =
    await collectionOnThisComputer({
      async relay(path, init, send) {
        if (down) throw Error("The server stopped answering.");
        if (init.method !== "POST" || !path.includes("/imports/") || uploads++) return send(init);
        down = true;
        await send(init).catch(() => undefined);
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

describe("sync setup's send", () => {
  const importing = (path: string, init: RequestInit) =>
    init.method === "POST" && path.includes("/imports/");
  const refused = (status: number) => Object.assign(Error(`refused ${status}`), { status });
  it.each(["refused", "finished", "write"])(
    "handles a local call overtaken by a move (%s)",
    async (move) => {
      const held = Promise.withResolvers<() => void>();
      let uploads = 0;
      let hold = false;
      const { ownerInvoke, sendUp, controller } = await collectionOnThisComputer({
        launch(options) {
          const worker = nodeLauncher(options);
          return {
            ...worker,
            postMessage(message) {
              const { command } = message as { command: PersistentCommand };
              if (hold && command.kind === "prepare")
                held.resolve(() => worker.postMessage(message));
              else worker.postMessage(message);
            },
          };
        },
        async relay(path, init, send) {
          if (importing(path, init) && ++uploads === 1 && move === "refused") throw refused(413);
          return send(init);
        },
      });
      hold = true;
      const call =
        move === "write"
          ? ownerInvoke(id(6), "overlap", { name: "Stale" })
          : ownerInvoke(id(5), "overlap");
      const release = await held.promise;
      hold = false;
      const unsent = await sendUp();
      release();
      if (move === "refused") {
        expect(String(unsent.get(id(1)))).toContain("refused 413");
        const error = await call.catch((cause: unknown) => cause);
        const notice = namingCollectionMove(String(ipcWireError(error)), "Items");
        expect(waitedForCollectionMove(notice)).toBe(true);
        expect(uploads).toBe(1);
        expect(await sendUp()).toEqual(new Map());
      } else {
        expect(unsent).toEqual(new Map());
        if (move === "write") await expect(call).rejects.toThrow("stopped accepting changes");
        else
          expect(await call).toMatchObject({
            place: { kind: "server" },
            result: [{ name: "Owner" }],
          });
      }
      await ownerInvoke(id(6), "after", { name: "Saved" });
      expect(await ownerInvoke(id(5), "read-after")).toMatchObject({
        result: [{ name: "Owner" }, { name: "Saved" }],
      });
      controller.abort();
    },
  );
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

  it("moves a Collection once when the server keeps it, but its answer and the check after it are lost", async () => {
    const failure = new TypeError("terminated");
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
          await send(init);
          throw failure;
        },
      });
    expect(await sendUp({ retry: retry() })).toEqual(new Map());
    expect(transferStatus(id(1))?.state).toBe("imported");
    expect(uploads).toHaveLength(1);
    expect((await owner.list({ limit: 50 })).datasets.map((list) => list.datasetId)).toEqual([
      id(1),
    ]);
    expect(await ownerInvoke(id(5), "owner-list")).toMatchObject({ result: [{ name: "Owner" }] });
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
});
