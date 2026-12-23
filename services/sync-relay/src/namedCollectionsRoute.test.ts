import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { TokenBucketLimiter } from "@dohc/service-http";
import {
  datasetPrincipalKey,
  describeDatasetRevision,
} from "@dohc/security-contract/dataset-artifacts";
import {
  appendLog,
  chatChannelCreate,
  jsonBody,
  logOp,
  request,
  resolveTestAccountSession,
  resetOpSeq,
  testHandler,
} from "./testing";
import { generateDatasetOperations } from "@dohc/security-contract/dataset-operations";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import { UnauthorizedError, type ResolveAccountSession } from "@dohc/workspace-auth/session";
import { createRelayDatasetHost } from "./datasetHost";
import { fixture as baseFixture, limits, owner, pushFile } from "./datasetTestFixture";
import { errorResponse } from "./errors";
import {
  createNamedCollectionAttachmentsRoute,
  createNamedCollectionsRoute,
  NAMED_COLLECTION_ATTACHMENT_READ_PATH,
  NAMED_COLLECTION_ATTACHMENT_UPLOAD_PATH,
  NAMED_COLLECTIONS_PATH,
  NAMED_COLLECTION_TARGET_HEADER,
} from "./namedCollectionsRoute";
import { createPhoneCollections } from "./phoneCollections";
import { streamsRequestBody } from "./relayRoutes";
import { insertShareGrant } from "./storage/shares";
import type { StorageContext } from "./storage/context";
import { fenceAccount, initializeAccountDeletion } from "./storage/accountDeletion";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const DATASET = id(1),
  TABLE = id(2),
  KEY = id(3),
  ITEM = id(4),
  AMOUNT = id(5),
  LIST = id(6),
  CREATE = id(7),
  EDIT = id(8),
  REMOVE = id(9);
const definition: DatasetDefinition = {
  formatVersion: 1,
  datasetId: DATASET,
  name: "Trip budget",
  schemaPath: "trip/schema.sql",
  operationsPath: "trip/operations.js",
  tables: [
    {
      tableId: TABLE,
      name: "Trip budget",
      sqlName: "records",
      primaryKey: "id",
      fields: [
        {
          fieldId: KEY,
          name: "Record ID",
          sqlColumn: "id",
          type: "text",
          required: true,
          unique: true,
          generated: "record-id",
        },
        {
          fieldId: ITEM,
          name: "Item",
          sqlColumn: "item",
          type: "text",
          required: false,
          unique: false,
        },
        {
          fieldId: AMOUNT,
          name: "Amount",
          sqlColumn: "amount",
          type: "number",
          required: false,
          unique: false,
        },
      ],
    },
  ],
  operations: [
    {
      operationId: LIST,
      name: "records.list",
      label: "View records",
      tableId: TABLE,
      kind: "read",
      access: "helper",
      readOnly: true,
      fieldIds: [KEY, ITEM, AMOUNT],
    },
    {
      operationId: CREATE,
      name: "records.create",
      label: "Create record",
      tableId: TABLE,
      kind: "create",
      access: "link",
      readOnly: false,
      fieldIds: [ITEM, AMOUNT],
    },
    {
      operationId: EDIT,
      name: "records.edit",
      label: "Edit record",
      tableId: TABLE,
      kind: "edit",
      access: "helper",
      readOnly: false,
      fieldIds: [ITEM, AMOUNT],
    },
    {
      operationId: REMOVE,
      name: "records.delete",
      label: "Delete record",
      tableId: TABLE,
      kind: "delete",
      access: "owner",
      readOnly: false,
      fieldIds: [],
    },
  ],
};
const schemaSql = `CREATE TABLE records(id TEXT PRIMARY KEY NOT NULL,item TEXT,amount REAL,"_record_version" INTEGER NOT NULL DEFAULT 1) STRICT;`;
const operationSource = generateDatasetOperations(definition);
const revision = describeDatasetRevision({ definition, revision: 1, schemaSql, operationSource });
const scope = { workspaceId: "w", datasetId: DATASET };
const VIEWER = "https://viewer.test";
const EXCHANGE = "named-collections-exchange-key";

const revoked = new Set<string>();
const resolveAccountSession: ResolveAccountSession = async (request) => {
  const match = /^session=([\w-]+):([\w-]+):(browser|phone|desktop)$/u.exec(
    request.headers.get("cookie") ?? "",
  );
  if (!match || revoked.has(match[2]!)) throw new UnauthorizedError();
  return {
    userId: match[1]!,
    sessionId: match[2]!,
    expiresAtMs: Number.MAX_SAFE_INTEGER,
    clientKind: match[3] as "browser" | "phone" | "desktop",
  };
};

function grant(storage: StorageContext, grantId: string, userId: string) {
  storage.createShare({
    share: {
      shareId: `share-${grantId}`,
      workspaceId: "w",
      granterUserId: "owner",
      selectorJson: JSON.stringify({ paths: ["trip"], versionId: null }),
      createdAtMs: 1,
    },
    grant: {
      grantId,
      shareId: `share-${grantId}`,
      principalKind: "user",
      principalUserId: userId,
      principalEmail: null,
      access: "edit",
      generation: 1,
      status: "active",
      createdAtMs: 1,
      revokedAtMs: null,
      parentGrantId: null,
    },
  });
}

async function trip(spec = definition) {
  const operationSource = generateDatasetOperations(spec);
  const revision = describeDatasetRevision({
    definition: spec,
    revision: 1,
    schemaSql,
    operationSource,
  });
  revoked.clear();
  const base = baseFixture(),
    directory = await mkdtemp(join(tmpdir(), "named-collections-"));
  const host = await createRelayDatasetHost({
    publicEditRelease: undefined,
    storage: base.storage,
    directory,
    blobDirectory: join(directory, "blobs"),
    limits,
    onShutdownError: (error) => {
      throw error;
    },
  });
  cleanups.push(async () => {
    await host.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
  });
  await host.activate(owner, {
    ...scope,
    revision,
    schemaSql,
    operationSource,
    capacityBytes: 1 << 20,
  });
  pushFile(base.storage, "dataset", null, {
    path: "trip/dataset.json",
    text: JSON.stringify({ datasetId: DATASET }),
  });
  const stamp = { ...scope, revision: 1, revisionSha256: revision.revisionSha256 };
  for (const [key, item, amount] of [
    ["flights", "Flights", 2560],
    ["hotel", "Hotel", 960],
  ] as const)
    await host.invoke(owner, {
      ...stamp,
      operationId: CREATE,
      input: {
        values: {
          [ITEM]:
            spec.tables[0]!.fields.find((f) => f.fieldId === ITEM)?.type === "text" ? item : null,
          [AMOUNT]: amount,
        },
      },
      idempotencyKey: key,
    });
  const storage = base.storage;
  initializeAccountDeletion(storage, "k".repeat(32));
  grant(storage, "ben-grant", "ben");
  host.setDataGrant(owner, {
    ...scope,
    grantId: "ben-grant",
    grant: {
      operationIds: [LIST, EDIT],
      discover: true,
      revision: 1,
      revisionSha256: revision.revisionSha256,
    },
  });
  const collections = createPhoneCollections({ storage, host });
  const route = createNamedCollectionsRoute({
    storage,
    collections,
    resolveAccountSession,
    publicOrigin: VIEWER,
    hasExchangeKey: (request) => request.headers.get("x-dohc-relay-exchange-key") === EXCHANGE,
    limiter: new TokenBucketLimiter(1_000, 1_000, 4_096),
    nowMs: () => 2_000,
  });
  async function call(
    operation: string,
    args: unknown,
    options: {
      as?: string;
      grantId?: string;
      headers?: Record<string, string | null>;
      body?: unknown;
    } = {},
  ) {
    const headers = new Headers({
      cookie: `session=${options.as ?? "ben:s1:browser"}`,
      origin: VIEWER,
      "x-dohc-relay-exchange-key": EXCHANGE,
      "content-type": "application/json",
    });
    for (const [name, value] of Object.entries(options.headers ?? {}))
      if (value === null) headers.delete(name);
      else headers.set(name, value);
    const response = await route(
      new Request(`http://relay.test${NAMED_COLLECTIONS_PATH}`, {
        method: "POST",
        headers,
        body: JSON.stringify(
          options.body ?? { grantId: options.grantId ?? "ben-grant", operation, args },
        ),
      }),
    ).catch((error: unknown) => errorResponse(error));
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }
  const rows = async () =>
    (
      (await call("collectionRecords", { datasetId: DATASET, tableId: TABLE })).body.result as {
        rows: { id: string; version: number; values: Record<string, unknown> }[];
      }
    ).rows;
  return { storage, host, collections, call, rows, stamp };
}

const notFound = { status: 404, body: expect.objectContaining({ ok: false, code: "not_found" }) };

it("names an owner's table for a canvas inside one read, and nobody else's", async () => {
  const { storage, host, collections } = await trip();
  const name = (userId: string, tableId = TABLE) =>
    storage.readShareTx(() => collections.canvasTable(userId, "w", DATASET, tableId));
  expect(name("owner")).toBe("Trip budget");
  expect(name("owner", ITEM)).toBeNull();
  expect(name("ben")).toBeNull();
  host.archiveDataset(owner, scope);
  expect(name("owner")).toBeNull();
});

async function phoneTrip(operations = [LIST], kind?: "relation" | "attachment") {
  const { host, storage, stamp, rows } = await trip({
    ...definition,
    tables: definition.tables.map((t) => ({
      ...t,
      fields: t.fields.map((field) =>
        field.fieldId !== ITEM || field.type !== "text" || !kind
          ? field
          : {
              ...field,
              type: kind,
              ...(kind === "relation"
                ? { relation: { datasetId: DATASET, tableId: TABLE, fieldId: KEY, many: false } }
                : {}),
            },
      ),
    })),
    operations: definition.operations.map((op) =>
      op.kind === "delete"
        ? { ...op, access: "helper" }
        : op.kind === "edit"
          ? { ...op, reversible: true }
          : op,
    ),
  });
  let check: (() => void) | undefined;
  let countdown = 0;
  const h = testHandler(storage, {
    datasetHost: host,
    resolvePhoneCapableAccountSession: async (req) => {
      const session = await resolveTestAccountSession(req);
      if (--countdown === 0) check?.();
      return session;
    },
  });
  resetOpSeq();
  const folderPath = "canvas-11111111-2222-4333-8444-555555555555";
  const room = chatChannelCreate("meet", { type: "chat", folderPath });
  await appendLog(h, "owner", "w", [logOp(room.opKind, room.payload)]);
  const created = await h(
    request(
      "owner",
      "/sync/w/canvas-shares",
      jsonBody({
        canvasFolder: folderPath,
        channelWireId: "meet",
        recipientUserId: "ben",
        access: "edit",
        lists: [
          {
            datasetId: DATASET,
            revision: stamp.revision,
            revisionSha256: stamp.revisionSha256,
            operationIds: operations,
          },
        ],
      }),
    ),
  );
  expect(created.status, await created.clone().text()).toBe(200);
  const { shareId, grantId, roomShareId } = await created.json();
  const route = "/sync/account/received-canvases/" + shareId + "/lists";
  const call = (
    operation: string,
    args: object = {},
    url = route,
    token = "phone:ben",
    writeRevision?: string,
  ) =>
    h(
      request(null, url, {
        ...jsonBody({ operation, args, writeRevision }),
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      }),
    );
  const downgrade = async () => {
    const r = await h(
      request(
        "owner",
        `/sync/shares/${shareId}/grants/${grantId}/retune`,
        jsonBody({ workspaceId: "w", access: "view" }),
      ),
    );
    expect(r.status).toBe(200);
  };
  const remove = () =>
    host.removeDataGrant(owner, {
      ...scope,
      principalKey: datasetPrincipalKey("w", grantId, "ben"),
    });
  const reading = (n: number, f: () => void) => {
    check = f;
    countdown = n;
  };
  return {
    host,
    storage,
    call,
    route,
    rows,
    grantId,
    stamp: { revision: stamp.revision, revisionSha256: stamp.revisionSha256 },
    write: (operation: string, args: object, revision: string) =>
      call(operation, args, route, "phone:ben", revision),
    room: route.replace(shareId, roomShareId),
    downgrade,
    remove,
    reading,
  };
}
const tableArgs = { datasetId: DATASET, tableId: TABLE };

it.each(["attachment", "relation"] as const)(
  "excludes %s changes from phone list writes",
  async (kind) => {
    const { call, write, stamp, rows } = await phoneTrip([LIST, EDIT, CREATE], kind);
    const { writeRevision, tables } = (
      await (await call("collection", { datasetId: DATASET })).json()
    ).result;
    expect(tables[0].canCreate).toBe(false);
    expect(tables[0].fields.find((f: { fieldId: string }) => f.fieldId === ITEM)?.editable).toBe(
      false,
    );
    const row = (await rows())[0]!;
    const args = { ...tableArgs, ...stamp, idempotencyKey: id(111) };
    const edit = await write(
      "collectionEdit",
      { ...args, recordId: row.id, expectedVersion: row.version, fieldId: ITEM, value: null },
      writeRevision,
    );
    expect((await edit.json()).result.refused.code).toBe("forbidden");
    const create = await write(
      "collectionCreate",
      { ...args, values: { [ITEM]: null } },
      writeRevision,
    );
    expect((await create.json()).result.refused.code).toBe("forbidden");
    expect(await rows()).toHaveLength(2);
  },
);

it("pins phone list writes to this invitation, the original operation and the read version", async () => {
  const { call, write, stamp, rows, host, grantId, downgrade } = await phoneTrip([
    LIST,
    CREATE,
    EDIT,
    REMOVE,
  ]);
  const describe = async () =>
    (await (await call("collection", { datasetId: DATASET })).json()).result;
  const { writeRevision } = await describe();
  expect(writeRevision).toMatch(/^[a-f0-9]{64}$/u);
  const row = (await rows())[0]!;
  const edit = {
    ...tableArgs,
    ...stamp,
    fieldId: ITEM,
    recordId: row.id,
    expectedVersion: row.version,
    value: "Taxi",
    idempotencyKey: id(101),
  };
  expect((await call("collectionEdit", edit)).status).toBe(404);
  expect((await write("collectionEdit", edit, "old")).status).toBe(404);
  const save = async (operation: string, args: object) => {
    const response = await write(operation, args, writeRevision);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    return (await response.json()).result;
  };
  expect(await save("collectionEdit", { ...edit, revision: 2 })).toEqual({ rulesChanged: true });
  const saved = await save("collectionEdit", edit);
  expect(saved.saved.priorValue).toBe(row.values[ITEM]);
  expect(await save("collectionEdit", edit)).toEqual(saved);
  expect(await save("collectionEdit", { ...edit, idempotencyKey: id(102) })).toMatchObject({
    refused: { code: "stale_record" },
  });
  const undo = {
    ...edit,
    idempotencyKey: id(103),
    value: row.values[ITEM],
    expectedVersion: saved.saved.version,
  };
  expect((await save("collectionEdit", undo)).saved.priorValue).toBe("Taxi");
  const add = { ...tableArgs, ...stamp, values: { [ITEM]: "Lunch" }, idempotencyKey: id(104) };
  const created = await save("collectionCreate", add);
  expect(await save("collectionCreate", add)).toEqual(created);
  expect(await rows()).toHaveLength(3);
  expect(
    await save("collectionDelete", {
      ...tableArgs,
      ...stamp,
      recordId: created.saved.id,
      expectedVersion: created.saved.version,
      idempotencyKey: id(105),
    }),
  ).toEqual({ saved: {} });
  expect(await rows()).toHaveLength(2);
  host.setDataGrant(owner, {
    ...scope,
    grantId,
    grant: { ...stamp, discover: true, operationIds: [LIST, CREATE] },
  });
  const fresh = await describe();
  expect(fresh.writeRevision).not.toBe(writeRevision);
  expect((await write("collectionCreate", add, writeRevision)).status).toBe(404);
  expect(
    (await (await write("collectionEdit", edit, fresh.writeRevision)).json()).result.refused.code,
  ).toBe("forbidden");
  await downgrade();
  expect((await describe()).writeRevision).toBeUndefined();
  expect((await write("collectionCreate", add, fresh.writeRevision)).status).toBe(404);
});
it("checks the phone list grant again before committing a new record", async () => {
  const { call, write, stamp, rows, reading, remove } = await phoneTrip([LIST, CREATE]);
  const { writeRevision } = (await (await call("collection", { datasetId: DATASET })).json())
    .result;
  reading(3, remove);
  const create = {
    ...tableArgs,
    ...stamp,
    values: { [ITEM]: "Lost grant" },
    idempotencyKey: id(106),
  };
  expect((await write("collectionCreate", create, writeRevision)).status).toBe(404);
  expect(await rows()).toHaveLength(2);
});

it("uses only the phone canvas list grant even for an Admin with a separate invitation", async () => {
  const { call, storage, route, room, remove } = await phoneTrip();
  expect(
    storage.members.invite({
      workspaceId: "w",
      actorUserId: "owner",
      workspaceName: "Home",
      email: "ben@dohc.test",
      recipientUserId: "ben",
      newMemberId: () => "member-ben",
      newGrantId: () => "member-grant",
      newShareId: () => "member-share",
      nowMs: 1,
    }),
  ).toMatchObject({ ok: true });
  expect(
    storage.members.setRole({
      workspaceId: "w",
      actorUserId: "owner",
      memberId: "member-ben",
      role: "admin",
    }),
  ).toMatchObject({ ok: true });
  const catalog = await call("collections");
  expect(catalog.status, await catalog.clone().text()).toBe(200);
  expect(catalog.headers.get("cache-control")).toContain("no-store");
  expect(await catalog.json()).toEqual({
    ok: true,
    result: { collections: [{ datasetId: DATASET, name: "Trip budget" }], nextCursor: null },
  });
  const described = await (await call("collection", { datasetId: DATASET })).json();
  expect(
    described.result.tables[0].fields.every((field: { editable: boolean }) => !field.editable),
  ).toBe(true);
  const rows = await (await call("collectionRecords", tableArgs)).json();
  expect(rows.result.rows).toHaveLength(2);
  for (const token of ["user:ben", "phone:owner", "phone:cara"])
    expect((await call("collections", {}, route, token)).status).toBe(404);
  expect((await call("collections", {}, room)).status).toBe(404);
  expect((await call("collections", { grantId: "ben-grant" })).status).toBeGreaterThanOrEqual(400);
  expect(
    (await call("collectionRecords", { ...tableArgs, search: "secret" })).status,
  ).toBeGreaterThanOrEqual(400);
  expect((await call("collectionAttachmentRead", tableArgs)).status).toBe(404);
  remove();
  expect((await (await call("collections")).json()).result.collections).toEqual([]);
  expect((await call("collectionRecords", tableArgs)).status).toBe(404);
});
it("continues past a hidden phone list without returning its ID in a cursor", async () => {
  const { host, call } = await phoneTrip();
  const hidden = id(0);
  // Simulate an internal catalog page boundary before the granted list.
  const read = host.list.bind(host);
  const pages = vi.spyOn(host, "list").mockImplementationOnce((auth, input) => {
    const visible = read(auth, input).datasets[0]!;
    return {
      datasets: [{ ...visible, datasetId: hidden, name: "Missing file" }],
      nextCursor: hidden,
    };
  });
  try {
    expect(await (await call("collections")).json()).toEqual({
      ok: true,
      result: { collections: [{ datasetId: DATASET, name: "Trip budget" }], nextCursor: null },
    });
    expect(pages).toHaveBeenCalledTimes(2);
  } finally {
    pages.mockRestore();
  }
});

it("drops a phone list when a downgrade removes its last operation", async () => {
  const { call, downgrade } = await phoneTrip([CREATE]);
  expect((await (await call("collections")).json()).result.collections).toHaveLength(1);
  await downgrade();
  expect((await (await call("collections")).json()).result.collections).toEqual([]);
  expect((await call("collection", { datasetId: DATASET })).status).toBe(404);
});
it("withholds a phone list when the owner removes just its grant during a record read", async () => {
  const { call, reading, remove } = await phoneTrip();
  reading(3, remove);
  expect((await call("collectionRecords", tableArgs)).status).toBe(404);
  expect((await (await call("collections")).json()).result.collections).toEqual([]);
});

it("lets a person invited by name read the table and change one field, and nothing else", async () => {
  const f = await trip();
  expect((await f.call("collections", {})).body).toEqual({
    ok: true,
    result: { collections: [{ datasetId: DATASET, name: "Trip budget" }], nextCursor: null },
  });
  const described = (await f.call("collection", { datasetId: DATASET })).body.result as {
    tables: { fields: { name: string; editable: boolean }[] }[];
  };
  expect(described.tables[0]!.fields.map(({ name, editable }) => [name, editable])).toEqual([
    ["Item", true],
    ["Amount", true],
  ]);
  const before = await f.rows();
  const hotel = before.find((row) => row.values[ITEM] === "Hotel")!;
  const edit = (value: unknown, expectedVersion: number, idempotencyKey: string) =>
    f.call("collectionEdit", {
      datasetId: DATASET,
      tableId: TABLE,
      recordId: hotel.id,
      fieldId: AMOUNT,
      value,
      expectedVersion,
      revision: 1,
      revisionSha256: revision.revisionSha256,
      idempotencyKey,
    });
  expect(await edit(1010, hotel.version, id(100))).toEqual({
    status: 200,
    body: { ok: true, result: { saved: { version: hotel.version + 1, priorValue: 960 } } },
  });
  expect((await edit(1010, hotel.version, id(100))).body).toEqual({
    ok: true,
    result: { saved: { version: hotel.version + 1, priorValue: 960 } },
  });
  const owners = await f.host.invoke(owner, {
    ...f.stamp,
    operationId: LIST,
    input: {},
    idempotencyKey: id(101),
  });
  expect(
    (owners.result as { rows: { id: string; values: Record<string, unknown> }[] }).rows.find(
      (row) => row.id === hotel.id,
    )?.values[AMOUNT],
  ).toBe(1010);
  expect((await edit(5, hotel.version, id(102))).body).toEqual({
    ok: true,
    result: { refused: { code: "stale_record", message: expect.any(String) } },
  });
  expect((await f.rows()).find((row) => row.id === hotel.id)?.values[AMOUNT]).toBe(1010);
  const one = await f.call("collectionRecords", {
    datasetId: DATASET,
    tableId: TABLE,
    recordId: hotel.id,
  });
  expect((one.body.result as { rows: unknown[] }).rows).toEqual([
    {
      id: hotel.id,
      version: hotel.version + 1,
      values: { [KEY]: hotel.id, [ITEM]: "Hotel", [AMOUNT]: 1010 },
    },
  ]);
  for (const operation of ["invoke", "changes", "collectionAction", "collectionAttachmentUpload"])
    expect(
      await f.call(operation, { datasetId: DATASET, tableId: TABLE }),
      operation,
    ).toMatchObject(notFound);
});

it("runs only read-only operations for a named recipient below Edit, whatever their data grant holds", async () => {
  const f = await trip();
  const ben = { kind: "named" as const, workspaceId: "w", userId: "ben", grantId: "ben-grant" };
  const list = async (auth: typeof ben | typeof owner, idempotencyKey: string) =>
    (
      (await f.host.invoke(auth, { ...f.stamp, operationId: LIST, input: {}, idempotencyKey }))
        .result as { rows: { id: string; version: number; values: Record<string, unknown> }[] }
    ).rows;
  let reads = 0;
  const hotel = async () =>
    (await list(owner, `owner-${reads++}`)).find((row) => row.values[ITEM] === "Hotel")!;
  const edit = async (amount: number, idempotencyKey: string) => {
    const row = await hotel();
    return f.host.invoke(ben, {
      ...f.stamp,
      operationId: EDIT,
      input: { id: row.id, expectedVersion: row.version, values: { [AMOUNT]: amount } },
      idempotencyKey,
    });
  };
  const retune = (access: string) =>
    expect(
      f.storage.retuneNamedShareGrant({
        shareId: "share-ben-grant",
        grantId: "ben-grant",
        access,
        changedAtMs: 3,
        guard() {},
      }).ok,
    ).toBe(true);

  // Below Edit, a named recipient runs only read-only operations.
  for (const access of ["comment", "view"]) {
    retune(access);
    const before = await hotel();
    await expect(edit(1, `${access}-edit`), access).rejects.toMatchObject({
      code: "not_authorized",
    });
    expect(await hotel(), access).toEqual(before);
    expect((await list(ben, `${access}-list`)).map((row) => row.values[ITEM]).sort()).toEqual([
      "Flights",
      "Hotel",
    ]);
  }
  retune("edit");
  await edit(1200, "edit-edit");
  expect((await hotel()).values[AMOUNT]).toBe(1200);
});

it("lets a workspace owner list, create, edit, and delete Collection records via workspaceId, while refusing non-owners and fenced owners", async () => {
  const f = await trip();
  const ownerCall = (operation: string, args: unknown, as = "owner:s-owner:browser") =>
    f.call(operation, args, {
      as,
      body: { workspaceId: scope.workspaceId, operation, args },
    });

  // Owner can list collections, create a new record, and delete it.
  expect((await ownerCall("collections", {})).body).toEqual({
    ok: true,
    result: { collections: [{ datasetId: DATASET, name: "Trip budget" }], nextCursor: null },
  });
  const created = await ownerCall("collectionCreate", {
    datasetId: DATASET,
    tableId: TABLE,
    values: { [ITEM]: "Train", [AMOUNT]: 120 },
    revision: 1,
    revisionSha256: revision.revisionSha256,
    idempotencyKey: id(120),
  });
  expect(created.status).toBe(200);
  const saved = (created.body.result as { saved?: { id: string; version: number } }).saved;
  expect(saved?.id).toBeTypeOf("string");

  const deleted = await ownerCall("collectionDelete", {
    datasetId: DATASET,
    tableId: TABLE,
    recordId: saved!.id,
    expectedVersion: saved!.version,
    revision: 1,
    revisionSha256: revision.revisionSha256,
    idempotencyKey: id(121),
  });
  expect(deleted.status).toBe(200);
  expect(deleted.body.result).toEqual({ saved: {} });
  expect((await f.rows()).some((row) => row.id === saved!.id)).toBe(false);

  // Non-owner and combined grantId+workspaceId payloads are refused with 404.
  expect(await ownerCall("collections", {}, "ben:s1:browser")).toMatchObject(notFound);
  expect(
    await f.call(
      "collections",
      {},
      {
        as: "owner:s-owner:browser",
        body: {
          workspaceId: scope.workspaceId,
          grantId: "ben-grant",
          operation: "collections",
          args: {},
        },
      },
    ),
  ).toMatchObject(notFound);

  // Fenced owner loses browser Collection access immediately.
  fenceAccount(f.storage, "k".repeat(32), "owner", "owner@dohc.test");
  expect(await ownerCall("collections", {})).toMatchObject(notFound);
});

it("answers only share-web's browser sign-in for the person's own invitation by name", async () => {
  const f = await trip();
  grant(f.storage, "cara-grant", "cara");
  const joined = {
    shareId: "s",
    principalEmail: null,
    access: "view",
    generation: 1,
    status: "active",
  } as const;
  f.storage.tx(() => {
    insertShareGrant(f.storage, {
      ...joined,
      grantId: "trip-link",
      principalKind: "link",
      principalUserId: null,
      createdAtMs: 2,
      revokedAtMs: null,
      parentGrantId: null,
    });
    insertShareGrant(f.storage, {
      ...joined,
      grantId: "ben-link",
      principalKind: "user",
      principalUserId: "ben",
      createdAtMs: 3,
      revokedAtMs: null,
      parentGrantId: "trip-link",
    });
  });
  const refused: Array<[string, Parameters<typeof f.call>[2]]> = [
    ["no exchange key", { headers: { "x-dohc-relay-exchange-key": null } }],
    ["wrong exchange key", { headers: { "x-dohc-relay-exchange-key": "other" } }],
    ["another origin", { headers: { origin: "https://elsewhere.test" } }],
    ["a bearer as well", { headers: { authorization: "Bearer session" } }],
    ["no cookie", { headers: { cookie: null } }],
    ["a phone sign-in", { as: "ben:s1:phone" }],
    ["a desktop sign-in", { as: "ben:s1:desktop" }],
    ["someone else's invitation", { as: "cara:s2:browser" }],
    ["a redeemed link's grant", { grantId: "ben-link" }],
    ["an unknown grant", { grantId: "nobody" }],
    [
      "extra fields",
      { body: { grantId: "ben-grant", operation: "collections", args: {}, as: "x" } },
    ],
  ];
  for (const [reason, options] of refused)
    expect(await f.call("collections", {}, options), reason).toMatchObject(notFound);
  expect(
    (await f.call("collections", {}, { as: "cara:s2:browser", grantId: "cara-grant" })).body,
  ).toEqual({ ok: true, result: { collections: [], nextCursor: null } });
  expect(
    await f.call(
      "collection",
      { datasetId: DATASET },
      { as: "cara:s2:browser", grantId: "cara-grant" },
    ),
  ).toMatchObject(notFound);
  expect((await f.call("collections", {})).status).toBe(200);
  revoked.add("s1");
  expect(await f.call("collections", {})).toMatchObject(notFound);
  revoked.clear();
  fenceAccount(f.storage, "k".repeat(32), "ben", "ben@dohc.test");
  expect(await f.call("collections", {})).toMatchObject(notFound);
});

it("excludes bulk read operations from relation lookups and relation label resolution even for owners", async () => {
  const f = await trip();
  const REL_DS = id(20),
    BULK_TABLE = id(21),
    BULK_KEY = id(22),
    BULK_NAME = id(23),
    BULK_READ = id(24),
    BULK_CREATE = id(25),
    REL_TABLE = id(27),
    REL_KEY = id(28),
    REL_LINK = id(29),
    REL_READ = id(30),
    REL_CREATE = id(31),
    REL_EDIT = id(32);

  const relDef: DatasetDefinition = {
    formatVersion: 1,
    datasetId: REL_DS,
    name: "Bulk relation",
    schemaPath: "rel/schema.sql",
    operationsPath: "rel/operations.js",
    tables: [
      {
        tableId: BULK_TABLE,
        name: "Bulk target",
        sqlName: "targets",
        primaryKey: "id",
        fields: [
          {
            fieldId: BULK_KEY,
            name: "ID",
            sqlColumn: "id",
            type: "text",
            required: true,
            unique: true,
            generated: "record-id",
          },
          {
            fieldId: BULK_NAME,
            name: "Name",
            sqlColumn: "name",
            type: "text",
            required: true,
            unique: false,
          },
        ],
      },
      {
        tableId: REL_TABLE,
        name: "Source",
        sqlName: "sources",
        primaryKey: "id",
        fields: [
          {
            fieldId: REL_KEY,
            name: "ID",
            sqlColumn: "id",
            type: "text",
            required: true,
            unique: true,
            generated: "record-id",
          },
          {
            fieldId: REL_LINK,
            name: "Target",
            sqlColumn: "target_id",
            type: "relation",
            required: false,
            unique: false,
            relation: { datasetId: REL_DS, tableId: BULK_TABLE, fieldId: BULK_KEY, many: false },
          },
        ],
      },
    ],
    operations: [
      {
        operationId: BULK_READ,
        name: "targets.bulkList",
        label: "Bulk list",
        tableId: BULK_TABLE,
        kind: "read",
        access: "owner",
        profile: "bulk",
        readOnly: true,
        fieldIds: [BULK_KEY, BULK_NAME],
      },
      {
        operationId: BULK_CREATE,
        name: "targets.create",
        label: "Create target",
        tableId: BULK_TABLE,
        kind: "create",
        access: "owner",
        readOnly: false,
        fieldIds: [BULK_NAME],
      },
      {
        operationId: REL_READ,
        name: "sources.list",
        label: "List sources",
        tableId: REL_TABLE,
        kind: "read",
        access: "owner",
        readOnly: true,
        fieldIds: [REL_KEY, REL_LINK],
      },
      {
        operationId: REL_CREATE,
        name: "sources.create",
        label: "Create source",
        tableId: REL_TABLE,
        kind: "create",
        access: "owner",
        readOnly: false,
        fieldIds: [REL_LINK],
      },
      {
        operationId: REL_EDIT,
        name: "sources.update",
        label: "Edit source",
        tableId: REL_TABLE,
        kind: "edit",
        access: "owner",
        readOnly: false,
        fieldIds: [REL_LINK],
      },
    ],
  };
  const relSql = [
    `CREATE TABLE targets(id TEXT PRIMARY KEY NOT NULL,name TEXT,"_record_version" INTEGER NOT NULL DEFAULT 1) STRICT;`,
    `CREATE TABLE sources(id TEXT PRIMARY KEY NOT NULL,target_id TEXT,"_record_version" INTEGER NOT NULL DEFAULT 1) STRICT;`,
  ].join("\n");
  const relSource = generateDatasetOperations(relDef);
  const relRev = describeDatasetRevision({
    definition: relDef,
    revision: 1,
    schemaSql: relSql,
    operationSource: relSource,
  });
  await f.host.activate(owner, {
    workspaceId: scope.workspaceId,
    revision: relRev,
    schemaSql: relSql,
    operationSource: relSource,
    capacityBytes: 1 << 20,
  });
  pushFile(f.storage, "rel-dataset", null, {
    path: "rel/dataset.json",
    text: JSON.stringify({ datasetId: REL_DS }),
  });
  const createdTarget = await f.host.invoke(owner, {
    workspaceId: scope.workspaceId,
    datasetId: REL_DS,
    revision: 1,
    revisionSha256: relRev.revisionSha256,
    operationId: BULK_CREATE,
    input: { values: { [BULK_NAME]: "Secret bulk label" } },
    idempotencyKey: id(130),
  });
  const targetId = String((createdTarget.result as { id: string }).id);
  await f.host.invoke(owner, {
    workspaceId: scope.workspaceId,
    datasetId: REL_DS,
    revision: 1,
    revisionSha256: relRev.revisionSha256,
    operationId: REL_CREATE,
    input: { values: { [REL_LINK]: targetId } },
    idempotencyKey: id(131),
  });

  const ownerCall = (operation: string, args: unknown) =>
    f.call(operation, args, {
      as: "owner:s-owner:browser",
      body: { workspaceId: scope.workspaceId, operation, args },
    });

  // Direct relation options lookup is refused when the target only has a bulk read.
  expect(
    await ownerCall("collectionRelationOptions", {
      datasetId: REL_DS,
      tableId: REL_TABLE,
      fieldId: REL_LINK,
    }),
  ).toMatchObject(notFound);

  // Reading source records succeeds without invoking the bulk target to resolve labels.
  const recs = await ownerCall("collectionRecords", { datasetId: REL_DS, tableId: REL_TABLE });
  expect(recs.status).toBe(200);
  expect((recs.body.result as { relations?: Record<string, unknown> }).relations).toEqual({});
});

it("stops answering once the owner removes the invitation or its Collection access", async () => {
  const f = await trip();
  expect((await f.rows()).length).toBe(2);
  f.host.setDataGrant(owner, { ...scope, grantId: "ben-grant", grant: null });
  expect(await f.call("collectionRecords", { datasetId: DATASET, tableId: TABLE })).toMatchObject(
    notFound,
  );
  f.storage.tx(() =>
    f.storage.db
      .prepare(
        "UPDATE sync_relay_share_grants SET status='revoked',revoked_at_ms=10 WHERE grant_id='ben-grant'",
      )
      .run(),
  );
  expect(await f.call("collections", {})).toMatchObject(notFound);
});

it("streams Collection attachment upload and download for owners and rejects revoked sessions", async () => {
  expect(
    streamsRequestBody(
      new URL(`http://relay.test${NAMED_COLLECTION_ATTACHMENT_UPLOAD_PATH}`),
      "POST",
    ),
  ).toBe(true);

  const f = await trip();
  const ATT_DS = id(40),
    ATT_TABLE = id(41),
    ATT_KEY = id(42),
    ATT_FILE = id(43),
    ATT_READ = id(44),
    ATT_CREATE = id(45),
    ATT_EDIT = id(46);

  const attDef: DatasetDefinition = {
    formatVersion: 1,
    datasetId: ATT_DS,
    name: "Receipts",
    schemaPath: "receipts/schema.sql",
    operationsPath: "receipts/operations.js",
    tables: [
      {
        tableId: ATT_TABLE,
        name: "Receipts",
        sqlName: "receipts",
        primaryKey: "id",
        fields: [
          {
            fieldId: ATT_KEY,
            name: "ID",
            sqlColumn: "id",
            type: "text",
            required: true,
            unique: true,
            generated: "record-id",
          },
          {
            fieldId: ATT_FILE,
            name: "Receipt",
            sqlColumn: "receipt",
            type: "attachment",
            required: false,
            unique: false,
          },
        ],
      },
    ],
    operations: [
      {
        operationId: ATT_READ,
        name: "receipts.list",
        label: "List receipts",
        tableId: ATT_TABLE,
        kind: "read",
        access: "owner",
        readOnly: true,
        fieldIds: [ATT_KEY, ATT_FILE],
      },
      {
        operationId: ATT_CREATE,
        name: "receipts.create",
        label: "Create receipt",
        tableId: ATT_TABLE,
        kind: "create",
        access: "owner",
        readOnly: false,
        fieldIds: [ATT_FILE],
      },
      {
        operationId: ATT_EDIT,
        name: "receipts.edit",
        label: "Edit receipt",
        tableId: ATT_TABLE,
        kind: "edit",
        access: "owner",
        readOnly: false,
        fieldIds: [ATT_FILE],
      },
    ],
  };
  const attSql = `CREATE TABLE receipts(id TEXT PRIMARY KEY NOT NULL,receipt TEXT,"_record_version" INTEGER NOT NULL DEFAULT 1) STRICT;`;
  const attSource = generateDatasetOperations(attDef);
  const attRev = describeDatasetRevision({
    definition: attDef,
    revision: 1,
    schemaSql: attSql,
    operationSource: attSource,
  });
  await f.host.activate(owner, {
    workspaceId: scope.workspaceId,
    revision: attRev,
    schemaSql: attSql,
    operationSource: attSource,
    capacityBytes: 1 << 20,
  });
  pushFile(f.storage, "att-dataset", null, {
    path: "receipts/dataset.json",
    text: JSON.stringify({ datasetId: ATT_DS }),
  });

  const attachments = createNamedCollectionAttachmentsRoute({
    storage: f.storage,
    collections: createPhoneCollections({ storage: f.storage, host: f.host }),
    resolveAccountSession,
    publicOrigin: VIEWER,
    hasExchangeKey: (req) => req.headers.get("x-dohc-relay-exchange-key") === EXCHANGE,
    limiter: new TokenBucketLimiter(1_000, 1_000, 4_096),
    nowMs: () => 2_000,
  });

  // Upload a >64 KiB file stream as owner.
  const bytes = new Uint8Array(70 * 1024);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 31) & 0xff;
  const meta = encodeURIComponent(
    JSON.stringify({
      datasetId: ATT_DS,
      tableId: ATT_TABLE,
      fieldId: ATT_FILE,
      revision: 1,
      revisionSha256: attRev.revisionSha256,
      idempotencyKey: id(140),
      name: "ticket.bin",
      contentType: "application/octet-stream",
      byteLength: bytes.byteLength,
    }),
  );
  const uploadRes = await attachments
    .upload(
      new Request(`http://relay.test${NAMED_COLLECTION_ATTACHMENT_UPLOAD_PATH}`, {
        method: "POST",
        headers: {
          cookie: "session=owner:s-att:browser",
          origin: VIEWER,
          "x-dohc-relay-exchange-key": EXCHANGE,
          [NAMED_COLLECTION_TARGET_HEADER]: JSON.stringify({ workspaceId: scope.workspaceId }),
          "x-dohc-app-meta": meta,
          "content-type": "application/octet-stream",
        },
        body: bytes,
      }),
    )
    .catch((err) => errorResponse(err));
  expect(uploadRes.status).toBe(200);
  const uploaded = (await uploadRes.json()) as {
    ok: boolean;
    result: { file: { fileId: string; name: string }; replayed: boolean };
  };
  expect(uploaded.ok).toBe(true);
  const fileId = uploaded.result.file.fileId;

  // Create a record attaching the uploaded fileId.
  const created = await f.call(
    "collectionCreate",
    {
      datasetId: ATT_DS,
      tableId: ATT_TABLE,
      values: { [ATT_FILE]: fileId },
      revision: 1,
      revisionSha256: attRev.revisionSha256,
      idempotencyKey: id(141),
    },
    {
      as: "owner:s-att:browser",
      body: {
        workspaceId: scope.workspaceId,
        operation: "collectionCreate",
        args: {
          datasetId: ATT_DS,
          tableId: ATT_TABLE,
          values: { [ATT_FILE]: fileId },
          revision: 1,
          revisionSha256: attRev.revisionSha256,
          idempotencyKey: id(141),
        },
      },
    },
  );
  expect(created.status).toBe(200);
  const recordId = String((created.body.result as { saved: { id: string } }).saved.id);

  // Stream the attachment back via read.
  const readRes = await attachments
    .read(
      new Request(`http://relay.test${NAMED_COLLECTION_ATTACHMENT_READ_PATH}`, {
        method: "POST",
        headers: {
          cookie: "session=owner:s-att:browser",
          origin: VIEWER,
          "x-dohc-relay-exchange-key": EXCHANGE,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          workspaceId: scope.workspaceId,
          args: {
            datasetId: ATT_DS,
            tableId: ATT_TABLE,
            recordId,
            fieldId: ATT_FILE,
            fileId,
          },
        }),
      }),
    )
    .catch((err) => errorResponse(err));
  expect(readRes.status).toBe(200);
  const downloaded = new Uint8Array(await readRes.arrayBuffer());
  expect(downloaded.byteLength).toBe(bytes.byteLength);
  expect(downloaded[0]).toBe(bytes[0]);
  expect(downloaded[downloaded.length - 1]).toBe(bytes[bytes.length - 1]);

  // Revoked session is refused.
  revoked.add("s-att");
  const refusedRead = await attachments
    .read(
      new Request(`http://relay.test${NAMED_COLLECTION_ATTACHMENT_READ_PATH}`, {
        method: "POST",
        headers: {
          cookie: "session=owner:s-att:browser",
          origin: VIEWER,
          "x-dohc-relay-exchange-key": EXCHANGE,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          workspaceId: scope.workspaceId,
          args: {
            datasetId: ATT_DS,
            tableId: ATT_TABLE,
            recordId,
            fieldId: ATT_FILE,
            fileId,
          },
        }),
      }),
    )
    .catch((err) => errorResponse(err));
  expect(refusedRead.status).toBe(404);
  revoked.clear();
});
