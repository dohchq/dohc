import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import type { AppBackendAuth } from "./appBackendAuthority";
import { createRelayDatasetHost, type RelayDatasetHost } from "./datasetHost";
import { limits } from "./datasetTestFixture";
import type { SyncRelayHandler } from "./server";
import type { StorageContext } from "./storage/context";
import { pendingCanvasDataKey } from "./storage/canvasShares";
import {
  appendLog,
  chatChannelCreate,
  claimWorkspace,
  closeTestStorages,
  json,
  jsonBody,
  logOp,
  request,
  resetOpSeq,
  tempRoot,
  testHandler,
  testStorage,
  type HandlerOverrides,
} from "./testing";

// Sharing a canvas with one person by email (ADR 0023) gives them its folder,
// its Room and the lists the owner includes, through one relay operation. Level
// changes, ending, Undo and leaving move all three together.

afterEach(closeTestStorages);
beforeEach(resetOpSeq);

const OWNER = "owner";
const BEN = "ben";
const WS = "workspace-canvas";
const CANVAS = "canvas-11111111-2222-4333-8444-555555555555";
const OTHER_CANVAS = "canvas-66666666-2222-4333-8444-555555555555";
const ROOM = "room-wire";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [SUBMIT, READ, EDIT] = [id(5), id(6), id(7)];
const definition: DatasetDefinition = {
  formatVersion: 1,
  datasetId: id(1),
  name: "Stock",
  schemaPath: `${CANVAS}/stock/schema.sql`,
  operationsPath: `${CANVAS}/stock/operations.js`,
  tables: [
    {
      tableId: id(2),
      name: "Stock",
      sqlName: "stock",
      primaryKey: "id",
      fields: [
        { fieldId: id(3), name: "ID", sqlColumn: "id", type: "text", required: true, unique: true },
        {
          fieldId: id(4),
          name: "Item",
          sqlColumn: "item",
          type: "text",
          required: true,
          unique: false,
        },
      ],
    },
  ],
  operations: [
    {
      operationId: SUBMIT,
      name: "submit",
      label: "Submit",
      tableId: id(2),
      kind: "create",
      access: "link",
      readOnly: false,
      fieldIds: [id(4)],
    },
    {
      operationId: READ,
      name: "read",
      label: "Read",
      tableId: id(2),
      kind: "read",
      access: "helper",
      readOnly: true,
      fieldIds: [id(3), id(4)],
    },
    {
      operationId: EDIT,
      name: "edit",
      label: "Edit",
      tableId: id(2),
      kind: "edit",
      access: "helper",
      readOnly: false,
      fieldIds: [id(4)],
    },
  ],
} as DatasetDefinition;
const schemaSql = "CREATE TABLE stock(id TEXT PRIMARY KEY NOT NULL,item TEXT NOT NULL);";
const operationSource = `globalThis.operations={
  submit(ctx,input){ctx.db.execute('INSERT INTO stock VALUES(?,?)',[ctx.requestId,input.item]);return true;},
  read(ctx){return ctx.db.query('SELECT item FROM stock ORDER BY item');},
  edit(ctx,input){ctx.db.execute('UPDATE stock SET item=? WHERE id=?',[input.item,input.id]);return true;}
};`;
const revision = describeDatasetRevision({ definition, revision: 1, schemaSql, operationSource });
const scope = { workspaceId: WS, datasetId: definition.datasetId };
const ownerAuth: AppBackendAuth = { kind: "named", workspaceId: WS, userId: OWNER };
const list = (operationIds: string[], overrides: Record<string, unknown> = {}) => ({
  datasetId: definition.datasetId,
  operationIds,
  revision: 1,
  revisionSha256: revision.revisionSha256,
  ...overrides,
});

type Setup = { storage: StorageContext; host: RelayDatasetHost; h: SyncRelayHandler };

async function setup(overrides: HandlerOverrides = {}): Promise<Setup> {
  const storage = (await testStorage()) as StorageContext;
  const directory = await tempRoot("canvas-share-datasets");
  const host = await createRelayDatasetHost({
    publicEditRelease: undefined,
    storage,
    directory,
    blobDirectory: join(directory, "blobs"),
    limits,
    onShutdownError: (error) => {
      throw error;
    },
  });
  // Closed before the storage under it.
  afterEach(() => host.close());
  const h = testHandler(storage, { datasetHost: host, ...overrides });
  await claimWorkspace(h, OWNER, WS);
  await appendLog(
    h,
    OWNER,
    WS,
    [
      chatChannelCreate(ROOM, { folderPath: CANVAS }),
      chatChannelCreate("dm-wire", { kind: "dm" }),
      chatChannelCreate("other-room", { folderPath: OTHER_CANVAS }),
    ].map((op) => logOp(op.opKind, op.payload)),
  );
  await host.activate(ownerAuth, {
    ...scope,
    revision,
    schemaSql,
    operationSource,
    capacityBytes: 1 << 20,
  });
  return { storage, host, h };
}

const share = (h: SyncRelayHandler, body: Record<string, unknown>, as = OWNER) =>
  h(
    request(
      as,
      `/sync/${WS}/canvas-shares`,
      jsonBody({
        canvasFolder: CANVAS,
        channelWireId: ROOM,
        recipientEmail: `${BEN}@dohc.test`,
        subjectName: "Print fair",
        access: "comment",
        lists: [list([READ])],
        ...body,
      }),
    ),
  );

async function shared(h: SyncRelayHandler, body: Record<string, unknown>) {
  const response = await share(h, body);
  expect(response.status, await response.clone().text()).toBe(200);
  return (await json(response)) as {
    shareId: string;
    grantId: string;
    roomShareId: string;
    roomGrantId: string;
  };
}

// What Ben reaches: the canvas files' level, the Room's level, and the list operations he can run.
async function reach(f: Setup, ids: { shareId: string; grantId: string; roomShareId: string }) {
  const level = async (shareId: string) => {
    const response = await f.h(request(BEN, `/sync/shares/${shareId}`));
    if (response.status === 404) return null;
    expect(response.status, await response.clone().text()).toBe(200);
    return (await json(response)).access;
  };
  const canvas = await level(ids.shareId);
  const room = await level(ids.roomShareId);
  let operations: string[] | null;
  try {
    operations = f.host
      .describe({ kind: "named", workspaceId: WS, userId: BEN, grantId: ids.grantId }, scope)
      .operations.map((operation) => operation.name);
  } catch {
    operations = null;
  }
  return { canvas, room, operations };
}

const post = (h: SyncRelayHandler, as: string, path: string, body?: unknown) =>
  h(request(as, path, body === undefined ? { method: "POST" } : jsonBody(body)));

const shareCount = (storage: StorageContext) =>
  Number(storage.db.prepare("SELECT count(*) AS n FROM sync_relay_shares").get()!.n);
const dataGrantCount = (storage: StorageContext) =>
  Number(storage.db.prepare("SELECT count(*) AS n FROM dohc_dataset_data_grants").get()!.n);

describe("sharing a canvas", () => {
  it("gives one person its folder, its Room and the included list, and moves them together", async () => {
    const f = await setup();
    const ids = await shared(f.h, { access: "edit", lists: [list([READ, EDIT])] });
    expect(await reach(f, ids)).toEqual({
      canvas: "edit",
      room: "read-write",
      operations: ["read", "edit"],
    });
    const received = await json(await f.h(request(BEN, `/sync/shares/${ids.shareId}`)));
    expect(received.subjectName).toBe("Print fair");

    // A lower level moves the Room with it, and the list runs only its reads.
    const retune = (access: string) =>
      post(f.h, OWNER, `/sync/shares/${ids.shareId}/grants/${ids.grantId}/retune`, {
        workspaceId: WS,
        access,
      });
    expect((await retune("view")).status).toBe(200);
    expect(await reach(f, ids)).toEqual({
      canvas: "view",
      room: "read-only",
      operations: ["read"],
    });
    expect((await retune("comment")).status).toBe(200);
    expect(await reach(f, ids)).toEqual({
      canvas: "comment",
      room: "read-write",
      operations: ["read"],
    });

    // Ending it ends all three; Undo brings all three back.
    const ended = await post(f.h, OWNER, `/sync/shares/${ids.shareId}/revoke`);
    expect(ended.status, await ended.clone().text()).toBe(200);
    expect(await reach(f, ids)).toEqual({ canvas: null, room: null, operations: null });
    const undo = (await json(ended)).undo as { undoId: string };
    const undone = await post(f.h, OWNER, `/sync/shares/${ids.shareId}/undo`, {
      undoId: undo.undoId,
    });
    expect(undone.status, await undone.clone().text()).toBe(200);
    expect(await reach(f, ids)).toEqual({
      canvas: "comment",
      room: "read-write",
      operations: ["read"],
    });

    // Leaving takes Ben off the canvas, its Room and its list, and off his list of shares.
    const left = await post(f.h, BEN, `/sync/shares/${ids.shareId}/leave`, { ended: false });
    expect(left.status, await left.clone().text()).toBe(200);
    expect(await reach(f, ids)).toEqual({ canvas: null, room: null, operations: null });
    const listed = await json(await f.h(request(BEN, "/sync/shares")));
    expect(JSON.stringify(listed)).not.toContain(ids.shareId);
    expect(JSON.stringify(listed)).not.toContain(ids.roomShareId);
  });

  it("ends by its grant too, and Undo of that brings the Room back", async () => {
    const f = await setup();
    const ids = await shared(f.h, { access: "view" });
    const ended = await post(
      f.h,
      OWNER,
      `/sync/shares/${ids.shareId}/grants/${ids.grantId}/revoke`,
      {
        workspaceId: WS,
      },
    );
    expect(ended.status, await ended.clone().text()).toBe(200);
    expect(await reach(f, ids)).toEqual({ canvas: null, room: null, operations: null });
    const { undoId } = (await json(ended)).undo as { undoId: string };
    expect((await post(f.h, OWNER, `/sync/shares/${ids.shareId}/undo`, { undoId })).status).toBe(
      200,
    );
    expect(await reach(f, ids)).toEqual({
      canvas: "view",
      room: "read-only",
      operations: ["read"],
    });
  });

  it("keeps the Room tied to the canvas share on the share's own routes", async () => {
    const f = await setup();
    const ids = await shared(f.h, {});
    const roomEnd = await post(f.h, OWNER, `/sync/shares/${ids.roomShareId}/revoke`);
    expect(roomEnd.status).toBe(409);
    expect((await json(roomEnd)).error).toBe(
      "This Room comes with a canvas share. Change the canvas share.",
    );
    const roomGrantEnd = await post(
      f.h,
      OWNER,
      `/sync/shares/${ids.roomShareId}/grants/${ids.roomGrantId}/revoke`,
      { workspaceId: WS },
    );
    expect(roomGrantEnd.status).toBe(409);
    const roomRetune = await post(
      f.h,
      OWNER,
      `/sync/shares/${ids.roomShareId}/grants/${ids.roomGrantId}/retune`,
      { workspaceId: WS, access: "read-only" },
    );
    expect(roomRetune.status).toBe(400);
    const roomLeave = await post(f.h, BEN, `/sync/shares/${ids.roomShareId}/leave`, {
      ended: false,
    });
    expect(roomLeave.status).toBe(404);
    // A link would share the canvas with people the Room and lists were never for.
    expect(
      (await post(f.h, OWNER, `/sync/${WS}/shares/${ids.shareId}/links`, { access: "view" }))
        .status,
    ).toBe(404);
    expect(await reach(f, ids)).toEqual({
      canvas: "comment",
      room: "read-write",
      operations: ["read"],
    });
  });

  it("is the owner's alone to make or change", async () => {
    const f = await setup();
    await claimWorkspace(f.h, "mallory", "mallory-home");
    expect((await share(f.h, {}, "mallory")).status).toBe(404);
    expect((await share(f.h, {}, BEN)).status).toBe(404);
    const ids = await shared(f.h, {});
    for (const as of [BEN, "mallory"]) {
      const retune = await post(
        f.h,
        as,
        `/sync/shares/${ids.shareId}/grants/${ids.grantId}/retune`,
        { workspaceId: WS, access: "edit" },
      );
      expect(retune.status).toBe(404);
      expect((await post(f.h, as, `/sync/shares/${ids.shareId}/revoke`)).status).toBe(404);
    }
    expect(await reach(f, ids)).toEqual({
      canvas: "comment",
      room: "read-write",
      operations: ["read"],
    });
  });

  it("waits for an invited person's account, then gives them the list too", async () => {
    const f = await setup({ resolveUserIdByEmail: () => null });
    const ids = await shared(f.h, {});
    const pending = f.storage.db
      .prepare("SELECT principal_key FROM dohc_dataset_data_grants")
      .all()
      .map((row) => String(row.principal_key));
    expect(pending).toEqual([pendingCanvasDataKey(WS, ids.grantId)]);
    // Ben's first request claims the invite, with its list.
    expect(await reach(f, ids)).toEqual({
      canvas: "comment",
      room: "read-write",
      operations: ["read"],
    });
  });

  it.each([
    [
      "a direct message",
      { channelWireId: "dm-wire" },
      400,
      "A direct message has no folder to share.",
    ],
    [
      "a Room the relay hasn't received",
      { channelWireId: "unsynced-wire" },
      400,
      "The relay has not received this group yet. Try again after it syncs.",
    ],
    [
      "another canvas's Room",
      { channelWireId: "other-room" },
      400,
      "This Room belongs to another canvas.",
    ],
    [
      "a list that isn't the owner's",
      { lists: [list([READ], { datasetId: id(99) })] },
      404,
      "Only lists you own in this home can come with a canvas.",
    ],
    [
      "write operations at Comment",
      { access: "comment", lists: [list([READ, EDIT])] },
      400,
      "At View or Comment, a list can only be read. Share the canvas at Edit to let them change it.",
    ],
    [
      "write operations at View",
      { access: "view", lists: [list([SUBMIT])] },
      400,
      "At View or Comment, a list can only be read. Share the canvas at Edit to let them change it.",
    ],
    [
      "a folder that isn't a canvas",
      { canvasFolder: "notes" },
      400,
      "canvasFolder must name a canvas folder, canvas-<id>.",
    ],
  ])("refuses %s, and shares nothing", async (_name, body, status, error) => {
    const f = await setup();
    const response = await share(f.h, body);
    expect(response.status, await response.clone().text()).toBe(status);
    expect((await json(response)).error).toBe(error);
    expect(shareCount(f.storage)).toBe(0);
    expect(dataGrantCount(f.storage)).toBe(0);
  });

  it("lands all of it or none of it", async () => {
    const f = await setup();
    // A list whose rules changed since the owner chose its operations: no share, no list grant.
    const changed = await share(f.h, { lists: [list([READ], { revisionSha256: "0".repeat(64) })] });
    expect(changed.status, await changed.clone().text()).toBe(409);
    expect(shareCount(f.storage)).toBe(0);
    expect(dataGrantCount(f.storage)).toBe(0);
    // Share rows that can't land take the list grant written before them back out.
    await shared(f.h, {});
    const taken = testHandler(f.storage, { datasetHost: f.host, newShareId: () => "share-0" });
    expect((await share(taken, { recipientEmail: "cara@dohc.test" })).status).toBe(500);
    expect(shareCount(f.storage)).toBe(2);
    expect(dataGrantCount(f.storage)).toBe(1);
  });
});
