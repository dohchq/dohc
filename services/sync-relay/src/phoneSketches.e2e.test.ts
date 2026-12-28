import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import {
  applySavedElements,
  foldScene,
  insertElementRevision,
  putSceneAsset,
  type ElementSnapshot,
} from "@dohc/excalidraw-scene";
import { UnauthorizedError, type ResolveAccountSession } from "@dohc/workspace-auth/session";
import { openEngineYdocProviderSession } from "@dohc/workspace-engine-client";
import * as Y from "yjs";
import { requireEngineBinaryOrSkip } from "../../../apps/desktop/src/testing/engineBinary";
import { deriveAutomationReplicaBearer } from "./automationReplicaCredential";
import type { AutomationReplica } from "./automationReplicas";
import { createSyncRelayHandler } from "./server";
import { startServerCopies, type ServerCopies } from "./serverCopies";
import type { StorageContext } from "./storage/context";
import { closeTestStorages, resolveTestActor, tempRoot, testStorage } from "./testing";
import { startAutomationRelay } from "./testing/automationRelay";
import { createComputerFixture } from "./testing/relayComputer";
import { testReplicas } from "./testing/replicas";

const engine = requireEngineBinaryOrSkip();
const WORKSPACE = "workspace-sketches";
const DEADLINE_MS = 30_000;
const RELAY_ORIGIN = "https://relay.example.test";
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PNG_BYTES = Buffer.from(PNG_BASE64, "base64");
const PNG_SHA256 = createHash("sha256").update(PNG_BYTES).digest("hex");
const PNG_DATA_URL = `data:image/png;base64,${PNG_BASE64}`;

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  await closeTestStorages();
});

const resolveAccountSession: ResolveAccountSession = async (request) => {
  const match = /^Bearer session:([\w-]+)$/u.exec(request.headers.get("authorization") ?? "");
  if (!match) throw new UnauthorizedError();
  return {
    userId: match[1]!,
    sessionId: `phone-${match[1]!}`,
    expiresAtMs: Number.MAX_SAFE_INTEGER,
    clientKind: "phone",
  };
};

function rect(
  id: string,
  version: number,
  versionNonce: number,
  extra: Partial<ElementSnapshot> = {},
): ElementSnapshot {
  return {
    id,
    type: "rectangle",
    x: 10,
    y: 20,
    width: 120,
    height: 80,
    angle: 0,
    strokeColor: "#1e1e1e",
    backgroundColor: "transparent",
    fillStyle: "solid",
    strokeWidth: 2,
    strokeStyle: "solid",
    roughness: 1,
    opacity: 100,
    groupIds: [],
    frameId: null,
    index: "a0",
    roundness: null,
    seed: 101,
    version,
    versionNonce,
    isDeleted: false,
    boundElements: null,
    updated: 1_700_000_000_000 + version,
    link: null,
    locked: false,
    ...extra,
  };
}

const computer = createComputerFixture({
  engine,
  workspaceId: WORKSPACE,
  deadlineMs: DEADLINE_MS,
  cleanup,
});

async function setupE2E() {
  const root = await tempRoot("phone-sketches-e2e");
  const storage = await testStorage();
  const key = new Uint8Array(32).fill(9);
  const namespace = "phone-sketches-e2e";
  let copies: ServerCopies | undefined;
  const relay = createSyncRelayHandler({
    storage,
    resolveActor: resolveTestActor,
    resolveAccountSession,
    resolvePhoneCapableAccountSession: resolveAccountSession,
    serverCopies: () => copies,
    relayPublicOrigin: RELAY_ORIGIN,
  });
  const relayUrl = await startAutomationRelay({ storage, relay, key, namespace, cleanup });
  const owner = await computer({
    root: join(root, "owner"),
    relayUrl,
    bearerToken: "user:owner",
    identity: { kind: "claim" },
  });
  await owner.sync();

  let beforeCopySync: (() => Promise<void>) | null = null;
  let failCopyRpc: string | null = null;
  let beforeCopyRpc: { method: string; run: () => Promise<unknown> } | null = null;
  let lane: Promise<void> = Promise.resolve();
  const row = storage.joinAutomationWorkspace({
    workspaceId: WORKSPACE,
    nowMs: Date.now(),
    reasons: ["account"],
  });
  if (!row) throw new Error("Failed to join automation workspace.");
  const copy = await computer({
    root: join(root, "server", "workspace"),
    relayUrl,
    bearerToken: deriveAutomationReplicaBearer(row, { key, namespace }),
    identity: {
      kind: "join",
      replicationEpoch: row.replicationEpoch,
      streamIdentity: row.streamIdentity,
    },
  });
  const baseSendRequest = copy.client.sendRequest.bind(copy.client);
  const copyClient = Object.assign(Object.create(Object.getPrototypeOf(copy.client)), copy.client, {
    sendRequest(
      request: Parameters<typeof baseSendRequest>[0],
      options?: Parameters<typeof baseSendRequest>[1],
    ) {
      if (failCopyRpc && request.method.includes(failCopyRpc)) {
        failCopyRpc = null;
        return Promise.reject(new Error(`injected fault on ${request.method}`));
      }
      if (beforeCopyRpc && request.method.includes(beforeCopyRpc.method)) {
        const { run } = beforeCopyRpc;
        beforeCopyRpc = null;
        return run().then(() => baseSendRequest(request, options));
      }
      return baseSendRequest(request, options);
    },
  }) as typeof copy.client;
  const sync = () => {
    const run = lane.then(async () => {
      if (beforeCopySync) {
        const hook = beforeCopySync;
        beforeCopySync = null;
        await hook();
      }
      await copy.sync();
    });
    lane = run.catch(() => undefined);
    return run;
  };
  const replica: AutomationReplica = {
    workspaceId: WORKSPACE,
    ownerUserId: "owner",
    incarnation: row.incarnation,
    reasons: row.reasons,
    startedAtMs: row.startedAtMs,
    pulledHead: 0,
    root: join(root, "server", "workspace"),
    metadataDir: join(root, "server", "metadata"),
    client: copyClient,
    workspace: copy.workspace,
    signal: copy.lifetime,
    nextRequestId: copy.nextRequestId,
    withRecordWork: (work) => work(),
    holdsWork: false,
    busy: () => false,
    sync,
    step: async () => {
      await sync();
      return true;
    },
  };
  const started = await startServerCopies({
    storage,
    root: join(root, "server"),
    engineExecutable: engine.require(),
    relayOrigin: RELAY_ORIGIN,
    key,
    namespace,
    startReplicas: async () => testReplicas((id) => (id === WORKSPACE ? replica : undefined)),
  });
  copies = started;
  cleanup.push(() => started.close());

  const call = async (operation: string, args: unknown, user = "owner") => {
    const response = await relay(
      new Request(`${relayUrl}/sync/${WORKSPACE}/ops/${operation}`, {
        method: "POST",
        headers: {
          authorization: `Bearer session:${user}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(args),
      }),
    );
    return {
      status: response.status,
      body: (await response.json().catch(() => null)) as Record<string, unknown> | null,
    };
  };

  const op = async (operation: string, args: unknown) => {
    const res = await call(operation, args, "owner");
    expect(res.status, `${operation}: ${JSON.stringify(res.body)}`).toBe(200);
    return res.body!.result as Record<string, unknown>;
  };

  return {
    storage,
    owner,
    copy,
    call,
    op,
    serverRoot: replica.root,
    onNextCopySync(hook: () => Promise<void>) {
      beforeCopySync = hook;
    },
    failNextCopyRpc(methodFragment: string) {
      failCopyRpc = methodFragment;
    },
    onNextCopyRpc(method: string, run: () => Promise<unknown>) {
      beforeCopyRpc = { method, run };
    },
  };
}

type E2E = Awaited<ReturnType<typeof setupE2E>>;
type ComputerSession = Awaited<ReturnType<typeof openEngineYdocProviderSession>>;

/** The computer edits the sketch and sends the edit to the relay, once its file has it too unless `settle` is false. */
async function editOnComputer(
  owner: E2E["owner"],
  path: string,
  objectId: string,
  key: string,
  edit: (provider: ComputerSession) => void | Promise<void>,
  settle = true,
) {
  const provider = await openEngineYdocProviderSession({
    transport: owner.client,
    workspace: owner.workspace,
    versionId: owner.versionId,
    path,
    expectedObjectId: objectId,
    contentKind: "scene",
    seedAbsentLineage: false,
    onRemoteUpdate: () => undefined,
  });
  try {
    const before = Y.encodeStateVector(provider.doc);
    await edit(provider);
    await provider.applyLocalUpdate(Y.encodeStateAsUpdate(provider.doc, before), {
      idempotencyKey: `desktop-${key}`,
      attribution: { actorKind: "human" },
      armSettle: false,
    });
    if (settle) await provider.settleNow({ summary: "Desktop edit" });
    await provider.close({ settle: false });
  } catch (error) {
    await provider.evict().catch(() => undefined);
    throw error;
  }
  await owner.sync();
}

it.skipIf(engine.missing)(
  "detects concurrent desktop edits on the same element against post-publication relay state",
  async () => {
    const { owner, op, onNextCopySync } = await setupE2E();
    const created = await op("createSketch", {
      path: "Race.excalidraw",
      requestId: "req-race-create",
    });
    const objectId = created.objectId as string;

    const initial = rect("el-shared", 1, 500, { x: 10 });
    await op("saveSketch", {
      path: "Race.excalidraw",
      objectId,
      requestId: "req-race-init",
      elements: [initial],
    });
    await owner.sync();

    // Helper: desktop edits el-shared to a winning revision and pushes to relay.
    const desktopEdit = (el: ElementSnapshot) =>
      editOnComputer(
        owner,
        "Race.excalidraw",
        objectId,
        `${el.version}-${el.versionNonce}`,
        ({ doc }) => void insertElementRevision(doc, el),
      );

    // Mid-flight race: the pre-save sync passes first; then BEFORE the post-save sync publishes,
    // desktop pushes a higher-version revision of el-shared to the relay.
    let syncCount = 0;
    const desktopWinner = rect("el-shared", 4, 10, { x: 400 });
    const armSecondSync = () =>
      onNextCopySync(async () => {
        syncCount += 1;
        if (syncCount === 1) armSecondSync();
        else await desktopEdit(desktopWinner);
      });
    armSecondSync();

    const phoneLoser = rect("el-shared", 2, 900, { x: 99 });
    const saved = await op("saveSketch", {
      path: "Race.excalidraw",
      objectId,
      requestId: "req-race-lose",
      elements: [phoneLoser],
    });
    expect(syncCount).toBe(2);
    expect(saved).toMatchObject({
      ok: true,
      lostElementIds: ["el-shared"],
      lostVersions: { "el-shared": 4 },
    });
    expect(saved.elements).toEqual([desktopWinner]);

    // Re-saving the kept draft bumped above the winning version with a fresh requestId wins cleanly.
    const phoneRetry = rect("el-shared", 5, 777, { x: 99 });
    const retried = await op("saveSketch", {
      path: "Race.excalidraw",
      objectId,
      requestId: "req-race-win",
      elements: [phoneRetry],
    });
    expect(retried).toMatchObject({ ok: true, lostElementIds: [] });
    expect(retried.elements).toEqual([phoneRetry]);
  },
  120_000,
);

it.skipIf(engine.missing)(
  "saves only on the scene the phone named, and answers with what that scene lacks",
  async () => {
    const { storage, owner, op, onNextCopySync } = await setupE2E();
    const path = "Held.excalidraw";
    const objectId = (await op("createSketch", { path, requestId: "req-held" })).objectId as string;
    const save = (requestId: string, elements: ElementSnapshot[], revision?: unknown) =>
      op("saveSketch", { path, objectId, requestId, elements, revision });
    const read = () => op("readSketch", { path });
    const edit = (key: string, elements: ElementSnapshot[], settle?: boolean) =>
      editOnComputer(
        owner,
        path,
        objectId,
        key,
        ({ doc }) => elements.forEach((e) => insertElementRevision(doc, e)),
        settle,
      );
    /** Runs once the Save has been applied to the server's copy, before the copy syncs again. */
    const duringSave = (run: () => Promise<void>) =>
      onNextCopySync(async () => onNextCopySync(run));
    const at = (id: string, version: number, index: string, extra = {}) =>
      rect(id, version, version * 10, { index, ...extra });
    /** The phone's scene after the answer, which must be the server's. */
    const expectServers = async (
      held: Record<string, unknown>,
      sent: ElementSnapshot[],
      answer: Record<string, unknown>,
    ) => {
      expect(answer).toMatchObject({ ok: true, base: held.revision });
      expect(answer).not.toHaveProperty("files");
      const now = await read();
      expect(
        applySavedElements(
          held.elements as ElementSnapshot[],
          sent,
          answer.changed as ElementSnapshot[],
          answer.removed as string[],
        ),
      ).toEqual(now.elements);
      expect([answer.revision, answer.appState]).toEqual([now.revision, now.appState]);
      return now;
    };

    const logCount = () =>
      (storage as StorageContext).db
        .prepare("SELECT COUNT(*) AS n FROM sync_relay_log WHERE workspace_id = ?")
        .get(WORKSPACE)!.n;
    const first = await save("req-first", [
      at("deleted", 1, "a0"),
      at("moved", 1, "a1"),
      at("both", 1, "a2"),
      at("mine", 1, "a3"),
    ]);
    // A phone that names no scene is given a whole one, as ever.
    expect(first).toMatchObject({ files: {}, revision: (await read()).revision });
    expect(await op("readSketch", { path, revision: first.revision })).toEqual({
      ok: true,
      unchanged: true,
      revision: first.revision,
    });

    await owner.sync();
    // Changed since: nothing is saved, and the phone reads what changed before it asks again.
    await edit("before", [at("mine", 5, "a3")]);
    const logged = logCount();
    const over = [at("mine", 6, "a3", { x: 99 })];
    expect(await save("req-stale", over, first.revision)).toMatchObject({
      ok: false,
      refusal: "stale",
    });
    expect(logCount()).toBe(logged);
    let held = await read();
    expect(held.elements).toContainEqual(at("mine", 5, "a3"));

    // Someone moves, deletes and out-edits elements while the Save runs.
    const sent = [...over, at("both", 2, "a2", { x: 50 }), at("new", 1, "a0V")];
    duringSave(() =>
      edit(
        "during",
        [at("deleted", 2, "a0", { isDeleted: true }), at("moved", 2, "a4"), at("both", 7, "a2")],
        false,
      ),
    );
    const raced = await save("req-raced", sent, held.revision);
    expect(raced).toMatchObject({ lostElementIds: ["both"], lostVersions: { both: 7 } });
    expect((raced.changed as ElementSnapshot[]).map((e) => e.id).sort()).toEqual(["both", "moved"]);
    expect(raced.removed).toEqual(["deleted"]);
    held = await expectServers(held, sent, raced);

    // The answer was lost, so the phone sends the same Save again, for the scene it still holds.
    const again = [at("new", 2, "a0V", { isDeleted: true }), at("later", 1, "a5")];
    await save("req-again", again, held.revision);
    const landed = logCount();
    expect(await save("req-again", again, held.revision)).toMatchObject({ refusal: "stale" });
    held = await read();
    const repeated = await save("req-again", again, held.revision);
    expect(repeated).toMatchObject({ changed: [], removed: [], lostElementIds: [] });
    expect(logCount()).toBe(landed);
    held = await expectServers(held, again, repeated);

    // A picture's bytes come only with a whole scene.
    const picture = at("picture", 1, "a6", {
      type: "image",
      fileId: "added",
      status: "saved",
      scale: [1, 1],
    });
    duringSave(() =>
      editOnComputer(
        owner,
        path,
        objectId,
        "picture",
        async (provider) => {
          const put = await provider.putSceneAsset!({
            id: "added",
            mimeType: "image/png",
            created: 1,
            bytes: PNG_BYTES,
            reservedBytes: 0,
          });
          if (put.status === "tooLarge") throw new Error("The picture is too large.");
          putSceneAsset(provider.doc, put.asset);
          insertElementRevision(provider.doc, picture);
        },
        false,
      ),
    );
    const pictured = await save("req-picture", [at("later", 2, "a5")], held.revision);
    held = await read();
    expect(pictured).toEqual({ ...held, lostElementIds: [] });
    expect(held).toMatchObject({ missingAssets: 0, files: { added: { dataURL: PNG_DATA_URL } } });

    const beside = [at("later", 3, "a5")];
    await expectServers(held, beside, await save("req-beside", beside, held.revision));
  },
  120_000,
);

it.skipIf(engine.missing)(
  "changes nothing for a stale Save of a sketch whose live history nobody has claimed",
  async () => {
    const { storage, owner, copy, op, onNextCopyRpc } = await setupE2E();
    const path = "Unclaimed.excalidraw";
    const written = await owner.files.writeTextFile({
      workspaceId: WORKSPACE,
      versionId: owner.versionId,
      path,
      text: JSON.stringify({ type: "excalidraw", elements: [rect("theirs", 1, 1)] }),
      publish: true,
      createOnly: true,
      metadata: { origin: "api", summary: "Seed unclaimed sketch" },
    });
    const objectId = written.moment.objectId;
    await owner.sync();
    await copy.sync();
    /** Opens the live history on the server's copy, and leaves it as it is unless `seed`. */
    const history = async (seed = false) => {
      const provider = await openEngineYdocProviderSession({
        transport: copy.client,
        workspace: copy.workspace,
        versionId: copy.versionId,
        path,
        expectedObjectId: objectId,
        contentKind: "scene",
        seedAbsentLineage: seed,
        onRemoteUpdate: () => undefined,
      });
      const { lineage, lineageClaimId } = provider;
      await provider.evict();
      return { lineage, lineageClaimId };
    };
    // A sync claims it, so it begins between the Save's sync and its first look at the sketch.
    onNextCopyRpc("ydoc.open", () => history(true));
    const logCount = () =>
      (storage as StorageContext).db
        .prepare("SELECT COUNT(*) AS n FROM sync_relay_log WHERE workspace_id = ?")
        .get(WORKSPACE)!.n;
    const logged = logCount();
    const save = (elements: ElementSnapshot[], revision: unknown) =>
      op("saveSketch", { path, objectId, requestId: "req-unclaimed", elements, revision });
    // The elements would be refused too, which the phone hears only once its scene is the server's.
    const image = { ...rect("mine", 1, 2), type: "image", fileId: "none" };
    expect(await save([image], "r".repeat(43))).toMatchObject({ ok: false, refusal: "stale" });
    expect(await history()).toEqual({ lineage: "existing", lineageClaimId: null });
    expect(logCount()).toBe(logged);

    const { revision } = await op("readSketch", { path });
    expect(await save([rect("mine", 1, 2, { index: "a1" })], revision)).toMatchObject({
      base: revision,
      lostElementIds: [],
    });
  },
  120_000,
);

it.skipIf(engine.missing)(
  "reads a never-opened sketch without mutating relay state, then seeds and saves edits cleanly",
  async () => {
    const { storage, owner, op, call, failNextCopyRpc } = await setupE2E();
    const fileId = "raw-img-1";
    const shape = rect("raw-rect", 1, 11);
    const imgEl: ElementSnapshot = {
      ...rect("raw-img-el", 1, 12, { index: "a1" }),
      type: "image",
      fileId,
      status: "saved",
      scale: [1, 1],
    };
    const originalText = JSON.stringify({
      type: "excalidraw",
      version: 2,
      elements: [shape, imgEl],
      appState: { gridModeEnabled: true },
      files: {
        [fileId]: {
          id: fileId,
          mimeType: "image/png",
          dataURL: PNG_DATA_URL,
          created: 1_700_000_000_000,
        },
      },
    });
    const written = await owner.files.writeTextFile({
      workspaceId: WORKSPACE,
      versionId: owner.versionId,
      path: "NeverOpened.excalidraw",
      text: originalText,
      publish: true,
      createOnly: true,
      metadata: { origin: "api", summary: "Seed never-opened sketch" },
    });
    const objectId = written.moment.objectId;
    await owner.sync();

    const db = (storage as StorageContext).db;
    const logCount = () =>
      Number(
        db
          .prepare("SELECT COUNT(*) AS n FROM sync_relay_log WHERE workspace_id = ?")
          .get(WORKSPACE)!.n,
      );
    const beforeRead = logCount();

    const read = await op("readSketch", { path: "NeverOpened.excalidraw" });
    expect(read).toMatchObject({
      ok: true,
      objectId,
      appState: { gridModeEnabled: true },
      missingAssets: 0,
      files: { [fileId]: expect.objectContaining({ dataURL: PNG_DATA_URL }) },
    });
    expect((read.elements as ElementSnapshot[]).map((e) => e.id)).toEqual([
      "raw-rect",
      "raw-img-el",
    ]);
    expect(logCount(), "reading a never-opened sketch must not publish anything").toBe(beforeRead);

    // A refused first save must not rewrite or seed the original never-opened sketch.
    const refusedFirstSave = await call("saveSketch", {
      path: "NeverOpened.excalidraw",
      objectId,
      requestId: "req-never-opened-bad-img",
      elements: [
        {
          ...rect("img-forbidden", 1, 20),
          type: "image",
          fileId: "forbidden-new-img",
          status: "saved",
          scale: [1, 1],
        },
      ],
    });
    expect(refusedFirstSave.status).toBe(400);
    expect(logCount(), "refused first save must not publish anything").toBe(beforeRead);
    await owner.sync();
    const untouched = await owner.files.readTextFile({
      workspaceId: WORKSPACE,
      versionId: owner.versionId,
      path: "NeverOpened.excalidraw",
    });
    expect(untouched?.text).toBe(originalText);

    // Legacy portable sketches with null elements/appState/files open cleanly as empty sketches.
    await owner.files.writeTextFile({
      workspaceId: WORKSPACE,
      versionId: owner.versionId,
      path: "LegacyNull.excalidraw",
      text: JSON.stringify({ type: "excalidraw", elements: null, appState: null, files: null }),
      publish: true,
      createOnly: true,
      metadata: { origin: "api", summary: "Seed legacy null sketch" },
    });
    await owner.sync();
    expect(await op("readSketch", { path: "LegacyNull.excalidraw" })).toMatchObject({
      ok: true,
      elements: [],
      appState: {},
      files: {},
      missingAssets: 0,
    });

    // Even with a transient blob-read failure during first save, seeding preserves the embedded
    // image intact in storage and a fresh read still sees it with zero missing assets.
    failNextCopyRpc("readBlob");
    const added = rect("phone-added", 1, 33, { index: "a2" });
    const saved = await op("saveSketch", {
      path: "NeverOpened.excalidraw",
      objectId,
      requestId: "req-never-opened-save",
      elements: [added],
    });
    expect(saved).toMatchObject({
      ok: true,
      lostElementIds: [],
      missingAssets: 1,
      revision: expect.any(String),
    });
    expect((saved.elements as ElementSnapshot[]).map((e) => e.id).sort()).toEqual([
      "phone-added",
      "raw-img-el",
      "raw-rect",
    ]);
    expect(await op("readSketch", { path: "NeverOpened.excalidraw" })).toMatchObject({
      ok: true,
      missingAssets: 0,
      files: { [fileId]: expect.objectContaining({ dataURL: PNG_DATA_URL }) },
    });

    await owner.sync();
    const after = await openEngineYdocProviderSession({
      transport: owner.client,
      workspace: owner.workspace,
      versionId: owner.versionId,
      path: "NeverOpened.excalidraw",
      expectedObjectId: objectId,
      contentKind: "scene",
      seedAbsentLineage: false,
      onRemoteUpdate: () => undefined,
    });
    try {
      const scene = foldScene(after.doc);
      expect(scene.elements.map((e) => e.id).sort()).toEqual([
        "phone-added",
        "raw-img-el",
        "raw-rect",
      ]);
      expect(scene.assets[fileId]).toMatchObject({ id: fileId, sha256: PNG_SHA256 });
    } finally {
      await after.evict().catch(() => undefined);
    }

    // A never-opened sketch whose image has non-canonical base64 ("gh==") is refused before
    // rewriting, so its bytes stay intact.
    const badAssetText = JSON.stringify({
      type: "excalidraw",
      version: 2,
      elements: [
        {
          ...rect("img-bad", 1, 1),
          type: "image",
          fileId: "bad-f",
          status: "saved",
          scale: [1, 1],
        },
      ],
      appState: {},
      files: {
        "bad-f": {
          id: "bad-f",
          mimeType: "image/png",
          dataURL: "data:image/png;base64,gh==",
          created: 1_700_000_000_000,
        },
      },
    });
    const badAssetWrite = await owner.files.writeTextFile({
      workspaceId: WORKSPACE,
      versionId: owner.versionId,
      path: "BadBase64.excalidraw",
      text: badAssetText,
      publish: true,
      createOnly: true,
      metadata: { origin: "api", summary: "Seed BadBase64.excalidraw" },
    });
    await owner.sync();
    const beforeBadSave = logCount();
    expect(
      await op("saveSketch", {
        path: "BadBase64.excalidraw",
        objectId: badAssetWrite.moment.objectId,
        requestId: "req-bad-base64",
        elements: [rect("new-box", 1, 9, { index: "a1" })],
      }),
    ).toMatchObject({ ok: false, refusal: "invalid" });
    expect(logCount()).toBe(beforeBadSave);
    await owner.sync();
    expect(
      (
        await owner.files.readTextFile({
          workspaceId: WORKSPACE,
          versionId: owner.versionId,
          path: "BadBase64.excalidraw",
        })
      )?.text,
    ).toBe(badAssetText);
  },
  120_000,
);

// A phone's delete and a computer's delete reach the server's history in different orders: the
// computer sends its picture deletes before the sketch's.
it.skipIf(engine.missing).each([
  { addedOn: "server", deletedOn: "phone" },
  { addedOn: "server", deletedOn: "computer" },
  { addedOn: "computer", deletedOn: "computer" },
] as const)(
  "brings back a sketch's picture added on the $addedOn when the $deletedOn deleted it",
  async ({ addedOn, deletedOn }) => {
    const { storage, owner, op, serverRoot } = await setupE2E();
    const path = "Pictured.excalidraw";
    const fileId = "picture-1";
    const picture: ElementSnapshot = {
      ...rect("picture", 1, 12),
      type: "image",
      fileId,
      status: "saved",
      scale: [1, 1],
    };
    const written = await owner.files.writeTextFile({
      workspaceId: WORKSPACE,
      versionId: owner.versionId,
      path,
      text: JSON.stringify({
        type: "excalidraw",
        version: 2,
        elements: [picture],
        appState: {},
        files: {
          [fileId]: { id: fileId, mimeType: "image/png", dataURL: PNG_DATA_URL, created: 1 },
        },
      }),
      publish: true,
      createOnly: true,
      metadata: { origin: "api", summary: "Seed pictured sketch" },
    });
    const objectId = written.moment.objectId;
    await owner.sync();
    // The first save moves the picture into its own file.
    const beside = rect("beside", 1, 13, { index: "a1" });
    if (addedOn === "server") {
      await op("saveSketch", {
        path,
        objectId,
        requestId: "req-pictured-save",
        elements: [beside],
      });
    } else {
      const provider = await openEngineYdocProviderSession({
        transport: owner.client,
        workspace: owner.workspace,
        versionId: owner.versionId,
        path,
        expectedObjectId: objectId,
        contentKind: "scene",
        seedAbsentLineage: true,
        onRemoteUpdate: () => undefined,
      });
      const unsaved = Y.encodeStateVector(provider.doc);
      insertElementRevision(provider.doc, beside);
      await provider.applyLocalUpdate(Y.encodeStateAsUpdate(provider.doc, unsaved), {
        idempotencyKey: "pictured-edit",
        attribution: { actorKind: "human" },
        armSettle: false,
      });
      await provider.settleNow({ summary: "Edit sketch" });
      await provider.close({ settle: false });
    }
    await owner.sync();
    const pngs = async (root: string) =>
      (await readdir(root, { recursive: true }))
        .map((file) => file.replaceAll("\\", "/"))
        .filter((file) => file.endsWith(".png"));
    const pictureMoments = () => {
      const db = new DatabaseSync(join(serverRoot, ".dohc/engine/engine.db"), { readOnly: true });
      try {
        return db.prepare("SELECT count(*) AS n FROM moments WHERE path LIKE '%.png'").get()!.n;
      } finally {
        db.close();
      }
    };
    const pictures = async () => ({
      server: (storage as StorageContext).db
        .prepare(
          "SELECT path FROM sync_relay_current_files WHERE workspace_id = ? AND path LIKE '%.png'",
        )
        .all(WORKSPACE)
        .map((row) => row.path),
      serverDisk: await pngs(serverRoot),
      computer: await pngs(owner.root),
    });
    const shown = { missingAssets: 0, files: { [fileId]: { dataURL: PNG_DATA_URL } } };
    expect(await op("readSketch", { path })).toMatchObject(shown);
    await owner.sync();
    const before = await pictures();
    expect(before.server).toEqual([expect.stringContaining(".png")]);
    expect(before.computer).toEqual(before.server);
    expect(before.serverDisk).toEqual(before.server);

    // The second round must follow the second delete, not the first.
    for (const round of ["first", "second"]) {
      let deleteMomentId: unknown;
      if (deletedOn === "phone") {
        const removed = await op("deleteFile", {
          path,
          expectedObjectId: objectId,
          requestId: `req-pictured-delete-${round}`,
        });
        expect(removed).toMatchObject({ ok: true, deleteMomentId: expect.any(String) });
        deleteMomentId = removed.deleteMomentId;
      } else {
        const current = await owner.files.readTextFile({
          workspaceId: WORKSPACE,
          versionId: owner.versionId,
          path,
        });
        const removed = await owner.files.deleteTextFile({
          workspaceId: WORKSPACE,
          versionId: owner.versionId,
          path,
          expectedObjectId: objectId,
          expectedSha256: createHash("sha256").update(current!.text!).digest("hex"),
          requestId: `req-pictured-delete-${round}`,
          metadata: { origin: "api", summary: "Delete pictured sketch" },
        });
        deleteMomentId = removed.moment.momentId;
      }
      await owner.sync();
      // The server takes the computer's delete in before the restore reads it.
      expect(await op("listFiles", {})).not.toMatchObject({
        files: expect.arrayContaining([expect.objectContaining({ path })]),
      });
      expect(await pictures()).toEqual({ server: [], serverDisk: [], computer: [] });

      const restore = () =>
        op("restoreDeletedFile", {
          path,
          objectId,
          deleteMomentId,
          requestId: `req-pictured-restore-${round}`,
        });
      expect(await restore()).toMatchObject({ ok: true, objectId });
      await owner.sync();
      expect(await pictures()).toEqual(before);
      expect(await op("readSketch", { path })).toMatchObject(shown);
      // A repeated request adds nothing.
      const recorded = pictureMoments();
      expect(await restore()).toMatchObject({ ok: true, objectId });
      expect(pictureMoments()).toBe(recorded);
      expect(await pictures()).toEqual(before);
    }
  },
  120_000,
);
