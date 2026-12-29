import { canvasReferences } from "./phoneWorkReferences";
import { createHash } from "node:crypto";
import { createDatasetJournal } from "@dohc/app-backend-runtime/journal";
import { encodeRecoveryManifest } from "@dohc/app-backend-runtime/recovery";
import { readFile, readdir } from "node:fs/promises";
import { PHONE_READS } from "@dohc/workspace-contracts/phone-reads";
import { ArrangeCanvas, arrangeCanvas, newCanvas, print } from "@dohc/workspace-contracts/canvas";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  describeDatasetRevision,
  operationSourceToApprove,
} from "@dohc/security-contract/dataset-artifacts";
import { generateDatasetOperations } from "@dohc/security-contract/dataset-operations";
import { AppBackendRuntimeError } from "@dohc/app-backend-runtime";
import { PersistentRuntimeError } from "@dohc/app-backend-runtime/persistent";
import { DatasetReopenWaitError } from "@dohc/app-backend-runtime/supervisor";
import {
  DATASET_STORAGE_FULL,
  parseDatasetDefinition,
  type DatasetDefinition,
  type DatasetDescription,
} from "@dohc/security-contract/dataset";
import { TokenBucketLimiter } from "@dohc/service-http";
import { UnauthorizedError, type ResolveAccountSession } from "@dohc/workspace-auth/session";
import type { RelayDatasetHost } from "./datasetHost";
import { owner, pushFile } from "./datasetTestFixture";
import { datasetHostFixture } from "./testing/datasetHostFixture";
import { errorResponse } from "./errors";
import { createPhoneCollections, PHONE_COLLECTION_PAGE } from "./phoneCollections";
import type { SyncRelayStorage } from "./storage";
import { fenceAccount, initializeAccountDeletion } from "./storage/accountDeletion";
import { prepareWorkReferenceRegistration } from "./storage/workReferences";
import { testAccountRoute } from "./testing/accountRoute";
import { seedNamedShare } from "./testing/seedNamedShare";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const DATASET = id(1),
  PEOPLE = id(2),
  KEY = id(3),
  NAME = id(4),
  PAID = id(5),
  BUTTON = id(6),
  CREATE = id(7),
  READ = id(8),
  NOTES = id(9),
  TEXT = id(10),
  NOTE_KEY = id(11),
  ADD_NOTE = id(12),
  EMAIL = id(13),
  RECEIPT = id(14),
  EDIT = id(16),
  REMOVE = id(17),
  GUESTS = id(18),
  GUEST_KEY = id(19),
  GUEST_NAME = id(20),
  GUEST_PAID = id(21),
  GUEST_STATUS = id(22),
  GUEST_READ = id(23),
  GUEST_CREATE = id(24),
  GUEST_REMOVE = id(25),
  GUEST_BALANCE = id(26),
  GUEST_TAGS = id(27);
const definition: DatasetDefinition = {
  formatVersion: 1,
  datasetId: DATASET,
  name: "Registrations",
  schemaPath: "registrations/schema.sql",
  operationsPath: "registrations/operations.js",
  tables: [
    {
      tableId: PEOPLE,
      name: "People",
      sqlName: "people",
      primaryKey: "id",
      fields: [
        { fieldId: KEY, name: "ID", sqlColumn: "id", type: "text", required: true, unique: true },
        {
          fieldId: NAME,
          name: "Name",
          sqlColumn: "name",
          type: "text",
          required: true,
          unique: false,
        },
        {
          fieldId: PAID,
          name: "Paid",
          sqlColumn: "paid",
          type: "checkbox",
          required: false,
          unique: false,
        },
        // The read leaves it out.
        {
          fieldId: EMAIL,
          name: "Email",
          sqlColumn: "email",
          type: "text",
          required: false,
          unique: false,
        },
        {
          fieldId: RECEIPT,
          name: "Receipt",
          sqlColumn: "receipt",
          type: "attachment",
          required: false,
          unique: false,
        },
        { fieldId: BUTTON, name: "Remind", type: "button" },
      ],
    },
    {
      tableId: NOTES,
      name: "Notes",
      sqlName: "notes",
      primaryKey: "id",
      fields: [
        {
          fieldId: NOTE_KEY,
          name: "ID",
          sqlColumn: "id",
          type: "text",
          required: true,
          unique: true,
        },
        {
          fieldId: TEXT,
          name: "Text",
          sqlColumn: "text",
          type: "text",
          required: true,
          unique: false,
        },
      ],
    },
    // As the desktop makes a table: the host gives each record its key, so a new record can start with defaults.
    {
      tableId: GUESTS,
      name: "Guests",
      sqlName: "guests",
      primaryKey: "id",
      fields: [
        {
          fieldId: GUEST_KEY,
          name: "Record ID",
          sqlColumn: "id",
          type: "text",
          required: true,
          unique: true,
          generated: "record-id",
        },
        {
          fieldId: GUEST_NAME,
          name: "Name",
          sqlColumn: "name",
          type: "text",
          required: false,
          unique: false,
        },
        {
          fieldId: GUEST_PAID,
          name: "Paid",
          sqlColumn: "paid",
          type: "checkbox",
          required: true,
          unique: false,
        },
        {
          fieldId: GUEST_BALANCE,
          name: "Balance",
          sqlColumn: "balance",
          type: "number",
          required: false,
          unique: false,
        },
        {
          fieldId: GUEST_TAGS,
          name: "Tags",
          sqlColumn: "tags",
          type: "multi-select",
          options: ["A", "B"],
          required: false,
          unique: false,
        },
        {
          fieldId: GUEST_STATUS,
          name: "Status",
          sqlColumn: "status",
          type: "select",
          required: true,
          unique: false,
          default: "Unpaid",
          options: ["Unpaid", "Paid"],
        },
      ],
    },
  ],
  operations: [
    {
      operationId: CREATE,
      name: "create",
      label: "Create",
      tableId: PEOPLE,
      kind: "create",
      access: "owner",
      readOnly: false,
      fieldIds: [KEY, NAME, PAID, EMAIL, RECEIPT],
    },
    {
      operationId: READ,
      name: "read",
      label: "Read",
      tableId: PEOPLE,
      kind: "read",
      access: "link",
      readOnly: true,
      fieldIds: [KEY, NAME, PAID, RECEIPT],
    },
    // It changes neither the ID nor the receipt.
    {
      operationId: EDIT,
      name: "edit",
      label: "Edit",
      tableId: PEOPLE,
      kind: "edit",
      access: "link",
      readOnly: false,
      fieldIds: [NAME, PAID],
      reversible: true,
    },
    {
      operationId: REMOVE,
      name: "remove",
      label: "Delete",
      tableId: PEOPLE,
      kind: "delete",
      access: "owner",
      readOnly: false,
      fieldIds: [],
    },
    // Notes take records but have no read.
    {
      operationId: ADD_NOTE,
      name: "addNote",
      label: "Add note",
      tableId: NOTES,
      kind: "create",
      access: "owner",
      readOnly: false,
      fieldIds: [NOTE_KEY, TEXT],
    },
    {
      operationId: GUEST_READ,
      name: "readGuests",
      label: "Read guests",
      tableId: GUESTS,
      kind: "read",
      access: "owner",
      readOnly: true,
      fieldIds: [GUEST_KEY, GUEST_NAME, GUEST_PAID, GUEST_BALANCE, GUEST_TAGS, GUEST_STATUS],
    },
    {
      operationId: GUEST_CREATE,
      name: "addGuest",
      label: "Add guest",
      tableId: GUESTS,
      kind: "create",
      access: "owner",
      readOnly: false,
      fieldIds: [GUEST_NAME, GUEST_PAID, GUEST_BALANCE, GUEST_TAGS, GUEST_STATUS],
    },
    {
      operationId: GUEST_REMOVE,
      name: "removeGuest",
      label: "Delete guest",
      tableId: GUESTS,
      kind: "delete",
      access: "owner",
      readOnly: false,
      fieldIds: [],
    },
  ],
};
const schemaSql = `CREATE TABLE people(id TEXT PRIMARY KEY NOT NULL,name TEXT NOT NULL,paid INTEGER,email TEXT,receipt TEXT,"_record_version" INTEGER NOT NULL DEFAULT 1) STRICT;
CREATE TABLE notes(id TEXT PRIMARY KEY NOT NULL,text TEXT NOT NULL,"_record_version" INTEGER NOT NULL DEFAULT 1) STRICT;
CREATE TABLE guests(id TEXT PRIMARY KEY NOT NULL,name TEXT,paid INTEGER NOT NULL,balance REAL,tags TEXT,status TEXT NOT NULL,"_record_version" INTEGER NOT NULL DEFAULT 1) STRICT;`;
const operationSource = generateDatasetOperations(definition);
const revision = describeDatasetRevision({ definition, revision: 1, schemaSql, operationSource });
const scope = { workspaceId: "w", datasetId: DATASET };
const collectionFile = {
  path: "registrations/dataset.json",
  text: JSON.stringify({ datasetId: DATASET }),
};
/** `r00` to `r50`: one more than a page. */
const KEYS = Array.from(
  { length: PHONE_COLLECTION_PAGE + 1 },
  (_, n) => `r${String(n).padStart(2, "0")}`,
);

// `Bearer session:<user>:<session>:<kind>`, refused once the session is revoked.
const revoked = new Set<string>();
const resolveAccountSession: ResolveAccountSession = async (request) => {
  const match = /^Bearer session:([\w-]+):([\w-]+):(phone|desktop)$/u.exec(
    request.headers.get("authorization") ?? "",
  );
  if (!match || revoked.has(match[2]!)) throw new UnauthorizedError();
  return {
    userId: match[1]!,
    sessionId: match[2]!,
    expiresAtMs: Number.MAX_SAFE_INTEGER,
    clientKind: match[3] as "phone" | "desktop",
  };
};

/** The owner's workspace `w` with Registrations and its records, behind the account route on a server with no copies. */
async function phone(
  keys = KEYS.slice(0, 2),
  { empty = false, limiter }: { empty?: boolean; limiter?: TokenBucketLimiter } = {},
) {
  revoked.clear();
  const { base, host, directory, close } = await datasetHostFixture("phone-collections-");
  cleanups.push(() => close({ maxRetries: 8, retryDelay: 25 }));
  if (!empty)
    await host.activate(owner, {
      ...scope,
      revision,
      schemaSql,
      operationSource,
      capacityBytes: 1024 * 1024,
    });
  pushFile(base.storage, "dataset", null, collectionFile);
  for (const key of keys)
    await host.invoke(owner, {
      ...scope,
      revision: 1,
      revisionSha256: revision.revisionSha256,
      operationId: CREATE,
      input: {
        values: {
          [KEY]: key,
          [NAME]: `Person ${key}`,
          [PAID]: key === "r00",
          [EMAIL]: `${key}@example.com`,
        },
      },
      idempotencyKey: key,
    });
  const storage = base.storage as SyncRelayStorage;
  // What the host does when it reads, which a test can add to, and how a test changes what it describes.
  let during: () => void = () => undefined;
  let admission: (() => Promise<void>) | undefined;
  let describing = (description: DatasetDescription) => description;
  // The list's history as the host names it, which a test replaces as restoring the list would.
  let history = (real: string) => real;
  const reading: Pick<
    RelayDatasetHost,
    | "savedCreate"
    | "list"
    | "describe"
    | "hostEpoch"
    | "invoke"
    | "dataUpload"
    | "dataReadFile"
    | "ownerRecordReads"
  > = {
    ownerRecordReads: host.ownerRecordReads,
    savedCreate(auth, input, authorize) {
      const saved = host.savedCreate(auth, input, authorize);
      during();
      return saved;
    },
    hostEpoch: (input) => history(host.hostEpoch(input)),
    list: host.list,
    describe: (auth, input) => describing(host.describe(auth, input)),
    invoke: async (auth, input) => {
      during();
      if (admission) await admission();
      const answer = await host.invoke(auth, input);
      during();
      return answer;
    },
    dataUpload: (auth, input, signal) => {
      during();
      return host.dataUpload(auth, input, signal);
    },
    dataReadFile: async (auth, input, signal) => {
      during();
      const answer = await host.dataReadFile(auth, input, signal);
      during();
      return answer;
    },
  };
  let check: ResolveAccountSession = resolveAccountSession;
  const phoneCollections = createPhoneCollections({ storage, host: reading });
  const route = testAccountRoute({
    storage,
    resolveAccountSession: (request) => check(request),
    copies: () => undefined,
    nowMs: () => 2_000,
    phoneCollections,
    ...(limiter ? { limiter } : {}),
  });
  async function opRaw(operation: string, args: unknown, as = "owner:phone-1:phone") {
    return await route(
      new Request(`http://relay.test/sync/w/ops/${operation}`, {
        method: "POST",
        headers: { authorization: `Bearer session:${as}`, "content-type": "application/json" },
        body: JSON.stringify(args),
      }),
      { route: "account-operation", workspaceId: "w", operation },
    ).catch((error: unknown) => errorResponse(error));
  }
  /** One Collection operation as `user:session:kind`, answered with its status and body. */
  async function op(operation: string, args: unknown, as = "owner:phone-1:phone") {
    const response = await opRaw(operation, args, as);
    const body = (await response.json()) as Record<string, unknown>;
    // The phone parses its list with the contract, so an answer that drifts from it fails here too.
    if (operation === "collections" && response.status === 200)
      PHONE_READS.collections.parse(body.result);
    return { status: response.status, body };
  }
  /** A file as the phone sends it: its bytes as the body, what it is in `x-dohc-app-meta`. */
  async function upload(
    meta: Record<string, unknown>,
    body: Uint8Array | ReadableStream<Uint8Array>,
    as = "owner:phone-1:phone",
  ) {
    const operation = "collectionAttachmentUpload";
    const response = await route(
      new Request(`http://relay.test/sync/w/ops/${operation}`, {
        method: "POST",
        headers: {
          authorization: `Bearer session:${as}`,
          "content-type": "application/octet-stream",
          "x-dohc-app-meta": encodeURIComponent(JSON.stringify(meta)),
        },
        body,
        duplex: "half",
      } as RequestInit),
      { route: "account-operation", workspaceId: "w", operation },
    ).catch((error: unknown) => errorResponse(error));
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }
  return {
    storage: base.storage,
    phoneCollections,
    blobs: async () =>
      (
        await readdir(join(directory, "blobs"), { recursive: true, withFileTypes: true }).catch(
          () => [],
        )
      ).filter((entry) => entry.isFile()).length,
    upload,
    showOnPhone: (showOnPhone: boolean) =>
      storage.setShowOnPhone({ userId: "owner", workspaceId: "w", showOnPhone }),
    host,
    op,
    opRaw,
    checking: (resolve: ResolveAccountSession) => {
      check = resolve;
    },
    records: (after?: unknown, as?: string) =>
      op(
        "collectionRecords",
        { datasetId: DATASET, tableId: PEOPLE, ...(after ? { after } : {}) },
        as,
      ),
    during: (run: () => void) => {
      during = run;
    },
    beforeInvoke: (run?: () => Promise<void>) => {
      admission = run;
    },
    describing: (alter: typeof describing) => {
      describing = alter;
    },
    restoring: (alter: typeof history) => {
      history = alter;
    },
  };
}

const ok = (result: unknown) => ({ status: 200, body: { ok: true, result } });
const notFound = { status: 404, body: expect.objectContaining({ ok: false, code: "not_found" }) };
const rowKeys = (answer: { body: Record<string, unknown> }) =>
  ((answer.body.result as { rows: { id: string }[] }).rows ?? []).map((row) => row.id);

it("lists, describes, and reads a Collection's records a page at a time", async () => {
  const f = await phone(KEYS);
  expect(await f.op("collections", {})).toEqual(
    ok({ collections: [{ datasetId: DATASET, name: "Registrations" }], nextCursor: null }),
  );
  // Names, IDs, types and the primary field of what each table's read gives, and which an edit changes; never a
  // button, a column, or an operation.
  const field = (fieldId: string, name: string, type: string, edit = false) => ({
    fieldId,
    name,
    type,
    editable: edit,
    reversible: edit,
  });
  expect(await f.op("collection", { datasetId: DATASET })).toEqual(
    ok({
      datasetId: DATASET,
      name: "Registrations",
      revision: 1,
      revisionSha256: revision.revisionSha256,
      history: expect.stringMatching(/^[0-9a-f]{64}$/),
      supportsDeleteHistory: true,
      readsRecordsById: true,
      tables: [
        {
          tableId: PEOPLE,
          name: "People",
          primaryFieldId: KEY,
          fields: [
            field(KEY, "ID", "text"),
            field(NAME, "Name", "text", true),
            field(PAID, "Paid", "checkbox", true),
            field(RECEIPT, "Receipt", "attachment"),
          ],
          // Required and optional inputtable create fields (including write-only Email and attachment Receipt).
          createFields: [
            { fieldId: KEY, name: "ID", type: "text", required: true },
            { fieldId: NAME, name: "Name", type: "text", required: true },
            { fieldId: PAID, name: "Paid", type: "checkbox", required: false },
            { fieldId: EMAIL, name: "Email", type: "text", required: false },
            { fieldId: RECEIPT, name: "Receipt", type: "attachment", required: false },
          ],
          canRead: true,
          canPlaceRecords: true,
          canCreate: true,
          canDelete: true,
        },
        {
          tableId: NOTES,
          name: "Notes",
          primaryFieldId: null,
          fields: [],
          createFields: [],
          canRead: false,
          canCreate: false,
          canDelete: false,
        },
        // The host's own record key isn't shown.
        {
          tableId: GUESTS,
          name: "Guests",
          primaryFieldId: null,
          fields: [
            field(GUEST_NAME, "Name", "text"),
            field(GUEST_PAID, "Paid", "checkbox"),
            field(GUEST_BALANCE, "Balance", "number"),
            { ...field(GUEST_TAGS, "Tags", "multi-select"), options: ["A", "B"] },
            { ...field(GUEST_STATUS, "Status", "select"), options: ["Unpaid", "Paid"] },
          ],
          createFields: [
            { fieldId: GUEST_NAME, name: "Name", type: "text", required: false },
            { fieldId: GUEST_PAID, name: "Paid", type: "checkbox", required: true },
            { fieldId: GUEST_BALANCE, name: "Balance", type: "number", required: false },
            {
              fieldId: GUEST_TAGS,
              name: "Tags",
              type: "multi-select",
              required: false,
              options: ["A", "B"],
            },
            {
              fieldId: GUEST_STATUS,
              name: "Status",
              type: "select",
              required: true,
              default: "Unpaid",
              options: ["Unpaid", "Paid"],
            },
          ],
          canRead: true,
          canPlaceRecords: true,
          canCreate: true,
          canDelete: true,
        },
      ],
    }),
  );
  const first = await f.records();
  expect(first.status).toBe(200);
  expect(first.body.result).toMatchObject({
    status: "ready",
    nextCursor: { id: "r49", value: "r49" },
    files: {},
    relations: {},
  });
  expect(rowKeys(first)).toEqual(KEYS.slice(0, PHONE_COLLECTION_PAGE));
  expect((first.body.result as { rows: unknown[] }).rows[0]).toEqual({
    id: "r00",
    version: 1,
    values: { [KEY]: "r00", [NAME]: "Person r00", [PAID]: true, [RECEIPT]: null },
  });
  const next = await f.records({ id: "r49", value: "r49" });
  expect(rowKeys(next)).toEqual(["r50"]);
  expect(next.body.result).toMatchObject({ status: "ready", nextCursor: null });
});

it("applies saved equality filters before paging and refuses inaccessible or invalid criteria", async () => {
  const f = await phone(KEYS);
  const query = (filters: unknown, extra = {}) =>
    f.op("collectionRecords", { datasetId: DATASET, tableId: PEOPLE, filters, ...extra });
  const unpaid = [
    { fieldId: PAID, value: false },
    { fieldId: RECEIPT, value: null },
  ];
  expect(rowKeys(await query(unpaid))).toEqual(KEYS.slice(1));
  expect(rowKeys(await query(unpaid, { search: " r0" }))).toEqual(KEYS.slice(1, 10));
  expect(rowKeys(await query(unpaid, { after: { id: "r49", value: "r49" } }))).toEqual(["r50"]);
  expect((await query(unpaid, { recordId: "r00" })).status).toBe(400);
  expect((await query([{ fieldId: EMAIL, value: null }])).status).toBe(400);
  for (const value of [0, ["no"]]) {
    expect((await query([{ fieldId: PAID, value }])).body.result).toEqual({
      status: "refused",
      reason: "unsupported-query",
    });
  }
  for (const filters of [null, {}, Array(21).fill(unpaid[0]), [{ fieldId: PAID, value: {} }]])
    expect((await query(filters)).status).toBe(400);
});

it("keeps zero and ordered multi-select values in the same read", async () => {
  const f = await phone([]);
  for (const [balance, tags] of [
    [0, ["A", "B"]],
    [1, ["A", "B"]],
    [0, ["B", "A"]],
  ] as const)
    await f.host.invoke(owner, {
      ...scope,
      revision: 1,
      revisionSha256: revision.revisionSha256,
      operationId: GUEST_CREATE,
      input: {
        values: {
          [GUEST_PAID]: false,
          [GUEST_STATUS]: "Unpaid",
          [GUEST_BALANCE]: balance,
          [GUEST_TAGS]: [...tags],
        },
      },
      idempotencyKey: balance + tags.join(""),
    });
  const response = await f.op("collectionRecords", {
    datasetId: DATASET,
    tableId: GUESTS,
    filters: [
      { fieldId: GUEST_BALANCE, value: 0 },
      { fieldId: GUEST_TAGS, value: ["A", "B"] },
    ],
  });
  expect(response.body.result).toMatchObject({
    status: "ready",
    rows: [{ values: { [GUEST_BALANCE]: 0, [GUEST_TAGS]: ["A", "B"] } }],
  });
});

it("refuses another account, Show on phone off, a revoked sign-in and a fenced account", async () => {
  const f = await phone();
  const byId = { datasetId: DATASET, tableId: PEOPLE, recordIds: ["r00", "r01"] };
  for (const operation of [
    "collections",
    "collection",
    "collectionRecords",
    "collectionRecordsById",
  ]) {
    const args =
      operation === "collectionRecordsById" ? byId : { datasetId: DATASET, tableId: PEOPLE };
    const only =
      operation === "collections" ? {} : operation === "collection" ? { datasetId: DATASET } : args;
    expect(await f.op(operation, only, "intruder:phone-2:phone")).toEqual(notFound);
  }
  f.showOnPhone(false);
  expect(await f.records()).toEqual(notFound);
  expect(await f.op("collectionRecordsById", byId)).toEqual(notFound);
  f.showOnPhone(true);
  // The owner's computer reads the list, but not several records by ID.
  const computer = "owner:desktop-1:desktop";
  expect((await f.records(undefined, computer)).status).toBe(200);
  expect(await f.op("collectionRecordsById", byId, computer)).toEqual(notFound);
  const described = await f.op("collection", { datasetId: DATASET }, computer);
  expect(described.body.result).not.toHaveProperty("readsRecordsById");
  revoked.add("phone-1");
  expect((await f.records()).status).toBe(401);
  expect((await f.op("collectionRecordsById", byId)).status).toBe(401);
  revoked.clear();
  initializeAccountDeletion(f.storage, "k".repeat(32));
  fenceAccount(f.storage, "k".repeat(32), "owner", "owner@dohc.test");
  expect(await f.records()).toEqual(notFound);
  expect(await f.op("collectionRecordsById", byId)).toEqual(notFound);
});

const byId = (f: Awaited<ReturnType<typeof phone>>, recordIds: unknown, tableId = PEOPLE) =>
  f.op("collectionRecordsById", { datasetId: DATASET, tableId, recordIds });

it("reads records by ID as one at a time does, and one bad record leaves the others", async () => {
  const f = await phone(KEYS.slice(0, 3));
  const one = async (recordId: string | number) =>
    f.op("collectionRecords", { datasetId: DATASET, tableId: PEOPLE, recordId });
  const [r00, r01] = await Promise.all(
    ["r00", "r01"].map(async (key) => ((await one(key)).body.result as { rows: object[] }).rows[0]),
  );
  const history = await historyOf(f);
  const answer = {
    status: "ready",
    history,
    rows: [r01, r00],
    nextCursor: null,
    unread: [],
    files: {},
    relations: {},
  };
  // Missing, or an ID of the wrong type: both are left out, and neither says which.
  expect(await byId(f, ["r01", "gone", 1, "r00", "r01"])).toEqual(ok(answer));
  expect((await byId(f, ["n1"], NOTES)).body.result).toEqual({
    status: "refused",
    reason: "no-read",
  });
  expect(await byId(f, KEYS)).toMatchObject({
    status: 400,
    body: { error: "This asks for 51 records, and one request reads at most 50." },
  });
  const stalled = new PersistentRuntimeError("worker_deadline", "Too slow.");
  let runs = 0;
  // The host runs `during` before and after each lookup.
  f.during(() => {
    if (++runs === 3) throw stalled;
  });
  expect(await byId(f, ["r01", "r02", "r00"])).toEqual(ok(answer));
  f.during(() => {
    throw stalled;
  });
  expect((await byId(f, ["r01", "r00"])).status).toBe(503);
  // A first lookup that fails after all the time there was still leaves the others their turn.
  const clock = performance.now.bind(performance);
  let late = 0;
  const now = vi.spyOn(performance, "now").mockImplementation(() => clock() + late);
  try {
    runs = 0;
    f.during(() => {
      if (++runs > 1) return;
      late += 2_000;
      throw stalled;
    });
    const slow = await byId(f, ["r02", "r01", "r00"]);
    expect(slow).toEqual(ok({ ...answer, rows: [], unread: ["r01", "r00"] }));
    expect(await byId(f, ["r01", "r00"])).toEqual(ok(answer));
  } finally {
    now.mockRestore();
  }
  // A Collection waiting to reopen fails every lookup alike, so the batch stops there.
  runs = 0;
  f.during(() => {
    if (++runs >= 3) throw new DatasetReopenWaitError(5_000);
  });
  expect(await byId(f, ["r01", "r00", "r02"])).toEqual(
    ok({ ...answer, rows: [r01], unread: ["r00", "r02"] }),
  );
  expect(runs).toBe(3);
  expect((await byId(f, ["r00", "r02"])).status).toBe(503);
  expect(runs).toBe(4);
  // Access or the list's history lost partway takes back what was already read.
  runs = 0;
  f.during(() => {
    if (++runs === 3) f.showOnPhone(false);
  });
  expect(await byId(f, ["r01", "r00"])).toEqual(notFound);
  f.showOnPhone(true);
  let restored = false;
  f.restoring((real) => (restored ? "restored" : real));
  runs = 0;
  f.during(() => {
    if (++runs === 3) restored = true;
  });
  expect(await byId(f, ["r01", "r00"])).toEqual(notFound);
});

it("charges a batch by its size, and names the records it had no allowance or room for", async () => {
  const f = await phone(KEYS.slice(0, 35), { limiter: new TokenBucketLimiter(3, 0.001, 10) });
  const first = await byId(f, KEYS.slice(0, 35));
  expect(rowKeys(first)).toEqual(KEYS.slice(0, 30));
  expect(first.body.result).toMatchObject({ unread: KEYS.slice(30, 35) });
  expect((await byId(f, KEYS.slice(30, 35))).status).toBe(503);

  const large = await phone([]);
  const long = ["a", "b", "c", "d", "e"];
  for (const key of long)
    await large.host.invoke(owner, {
      ...scope,
      revision: 1,
      revisionSha256: revision.revisionSha256,
      operationId: CREATE,
      input: {
        values: { [KEY]: key, [NAME]: key.repeat(60_000), [PAID]: false, [EMAIL]: null },
      },
      idempotencyKey: key,
    });
  const answer = await byId(large, long);
  expect(rowKeys(answer)).toEqual(long.slice(0, 4));
  expect(answer.body.result).toMatchObject({ unread: ["e"] });
});

/** One field's change to record `r01`, as the phone sends it. */
const edit = (
  f: Awaited<ReturnType<typeof phone>>,
  change: Record<string, unknown> = {},
  as?: string,
) =>
  f.op(
    "collectionEdit",
    {
      datasetId: DATASET,
      tableId: PEOPLE,
      recordId: "r01",
      fieldId: NAME,
      value: "Maya",
      expectedVersion: 1,
      revision: 1,
      revisionSha256: revision.revisionSha256,
      idempotencyKey: id(100),
      ...change,
    },
    as,
  );
/** Record `r01`, read again by its key. */
const r01 = async (f: Awaited<ReturnType<typeof phone>>) => {
  const answer = await f.op("collectionRecords", {
    datasetId: DATASET,
    tableId: PEOPLE,
    recordId: "r01",
  });
  expect(answer.status).toBe(200);
  const rows = (answer.body.result as { rows: { version: number; values: object }[] }).rows;
  expect(rows).toHaveLength(1);
  return rows[0]!;
};

it("saves a field's change, replays its retry, and undoes it with the prior value", async () => {
  const f = await phone();
  expect(await edit(f)).toEqual(ok({ saved: { version: 2, priorValue: "Person r01" } }));
  expect(await r01(f)).toMatchObject({ version: 2, values: { [NAME]: "Maya" } });
  // The same key and stamp answer the same receipt, with no second version.
  expect(await edit(f)).toEqual(ok({ saved: { version: 2, priorValue: "Person r01" } }));
  expect((await r01(f)).version).toBe(2);
  // The same key with another payload: the phone never changes a change it resends, so the rules changed between tries.
  expect(await edit(f, { value: "Maya L." })).toEqual(ok({ rulesChanged: true }));
  expect(await r01(f)).toMatchObject({ version: 2, values: { [NAME]: "Maya" } });
  // Undo: the prior value at the saved version, with a new key.
  expect(
    await edit(f, { value: "Person r01", expectedVersion: 2, idempotencyKey: id(101) }),
  ).toEqual(ok({ saved: { version: 3, priorValue: "Maya" } }));
  expect(await r01(f)).toMatchObject({ version: 3, values: { [NAME]: "Person r01" } });
  // A checkbox takes a boolean, and an optional one null, which its Undo puts back.
  expect(
    await edit(f, { fieldId: PAID, value: null, expectedVersion: 3, idempotencyKey: id(102) }),
  ).toEqual(ok({ saved: { version: 4, priorValue: false } }));
  expect(
    await edit(f, { fieldId: PAID, value: true, expectedVersion: 4, idempotencyKey: id(103) }),
  ).toEqual(ok({ saved: { version: 5, priorValue: null } }));
  expect(
    await edit(f, { fieldId: PAID, value: null, expectedVersion: 5, idempotencyKey: id(104) }),
  ).toEqual(ok({ saved: { version: 6, priorValue: true } }));
});

/** A new guest, as the phone sends it. */
const addGuest = (f: Awaited<ReturnType<typeof phone>>, change: Record<string, unknown> = {}) =>
  f.op("collectionCreate", {
    datasetId: DATASET,
    tableId: GUESTS,
    revision: 1,
    revisionSha256: revision.revisionSha256,
    idempotencyKey: id(110),
    values: { [GUEST_NAME]: "Maya" },
    ...change,
  });
const guests = async (f: Awaited<ReturnType<typeof phone>>) =>
  rowKeys(await f.op("collectionRecords", { datasetId: DATASET, tableId: GUESTS }));
const historyOf = async (f: Awaited<ReturnType<typeof phone>>) =>
  ((await f.op("collection", { datasetId: DATASET })).body.result as { history: string }).history;

const deleteRequest = (history?: string) => ({
  datasetId: DATASET,
  tableId: PEOPLE,
  recordId: "r01",
  expectedVersion: 1,
  revision: 1,
  revisionSha256: revision.revisionSha256,
  idempotencyKey: id(126),
  history,
});

it("requires the original history on delete and preserves the exact retry", async () => {
  const f = await phone();
  const history = await historyOf(f);
  const remove = (value?: string) => f.op("collectionDelete", deleteRequest(value));
  expect(await remove()).toEqual(
    ok({
      refused: {
        code: "update_required",
        message:
          "Update dohc to delete records. In a browser, reload the page. If you already tried to delete this record, check whether it’s still in the list.",
      },
    }),
  );
  expect((await remove("bad")).status).toBe(400);
  expect(await remove("0".repeat(64))).toEqual(ok({ historyChanged: true }));
  expect(rowKeys(await f.records())).toEqual(["r00", "r01"]);
  expect(await remove(history)).toEqual(ok({ saved: {} }));
  expect(await remove(history)).toEqual(ok({ saved: {} }));
  expect(rowKeys(await f.records())).toEqual(["r00"]);
  f.restoring(() => "later");
  expect(await remove(history)).toEqual(ok({ historyChanged: true }));
});

it("never deletes a different record or replays an imported receipt across a recovery", async () => {
  const source = await phone();
  const old = { ...deleteRequest(await historyOf(source)), recordId: "r00" };
  expect(await source.op("collectionDelete", old)).toEqual(ok({ saved: {} }));
  const journal = createDatasetJournal({
    db: source.storage.db,
    transaction: (run) => source.storage.tx(run),
  });
  const sourceCursor = journal.head(scope, () => {}).cursor;
  journal.fence({ expected: sourceCursor, authorize() {} });
  const archive = await source.host.exportRecovery(owner, scope);
  const restore = async (value: string) => {
    const f = await phone([], { empty: true });
    await f.host.importRecovery(owner, {
      ...scope,
      transferId: "restore-registrations",
      manifestSha256: createHash("sha256")
        .update(
          encodeRecoveryManifest(archive.manifest, {
            maxTotalBytes: f.storage.options.workspaceQuotaBytes,
          }),
        )
        .digest("hex"),
      sourceCursor,
      activate: true,
      stream: archive.stream(),
    });
    const history = await historyOf(f);
    expect(await f.op("collectionDelete", old)).toEqual(ok({ historyChanged: true }));
    expect(await edit(f, { history, value })).toMatchObject(ok({ saved: { version: 2 } }));
    return f;
  };
  const first = await restore("Ana");
  const second = await restore("Ben");
  const deletion = {
    ...deleteRequest(await historyOf(first)),
    expectedVersion: 2,
    idempotencyKey: id(127),
  };
  expect(await historyOf(second)).not.toBe(deletion.history);
  expect(await second.op("collectionDelete", deletion)).toEqual(ok({ historyChanged: true }));
  expect(await r01(first)).toMatchObject({ version: 2, values: { [NAME]: "Ana" } });
  expect(await r01(second)).toMatchObject({ version: 2, values: { [NAME]: "Ben" } });
  expect(await first.op("collectionDelete", deletion)).toEqual(ok({ saved: {} }));
  expect(rowKeys(await first.records())).toEqual([]);
  expect(await r01(second)).toMatchObject({ version: 2, values: { [NAME]: "Ben" } });
});

it("binds deletes to the same phone session before the body, the write and the answer", async () => {
  const f = await phone();
  const request = deleteRequest(await historyOf(f));
  const send = () => f.op("collectionDelete", request);
  expect(await f.op("collectionDelete", request, "owner:phone-1:desktop")).toEqual(notFound);
  const expired = await f.op("collectionDelete", request, "invalid");
  expect(expired.status).toBe(401);
  let invokes = 0;
  f.during(() => {
    invokes++;
  });
  for (const at of [1, 2, 3]) {
    for (const loss of ["session", "client", "user", "expiry"]) {
      let count = 0;
      f.checking(async (req) => {
        const active = await resolveAccountSession(req);
        if (++count !== at) return active;
        if (loss === "expiry") throw new UnauthorizedError();
        if (loss === "client") return { ...active, clientKind: "desktop" };
        if (loss === "user") return { ...active, userId: "ben" };
        return { ...active, sessionId: "other" };
      });
      expect(await send(), loss + " at " + at).toEqual(loss === "expiry" ? expired : notFound);
    }
  }
  expect(invokes).toBe(0);
  f.checking(resolveAccountSession);
  expect(rowKeys(await f.records())).toEqual(["r00", "r01"]);
});

it("hides provisional delete answers if the final phone check fails", async () => {
  const f = await phone();
  const history = await historyOf(f);
  const expired = await f.op("collectionDelete", deleteRequest(history), "invalid");
  for (const value of [undefined, "bad", "0".repeat(64)]) {
    for (const expiry of [false, true]) {
      let checks = 0;
      f.checking(async (req) => {
        const active = await resolveAccountSession(req);
        if (++checks !== 4) return active;
        if (expiry) throw new UnauthorizedError();
        return { ...active, sessionId: "another" };
      });
      expect(await f.op("collectionDelete", deleteRequest(value))).toEqual(
        expiry ? expired : notFound,
      );
      expect(checks).toBe(4);
    }
  }
  f.checking(resolveAccountSession);
  expect(rowKeys(await f.records())).toEqual(["r00", "r01"]);
});

it.each(["expiry", "permission"] as const)(
  "hides owner delete and replay when %s is observed only once after commit",
  async (loss) => {
    const f = await phone();
    const request = deleteRequest(await historyOf(f));
    const send = () => f.opRaw("collectionDelete", request);
    const baseline = await f.opRaw(
      "collectionDelete",
      request,
      loss === "expiry" ? "invalid" : "owner:phone-1:desktop",
    );
    const body = await baseline.json();
    expect(baseline.status).toBe(loss === "expiry" ? 401 : 404);
    for (const at of [1, 2]) {
      let invoked = 0,
        checked = 0;
      f.during(() => {
        if (++invoked !== 2) return;
        f.checking(async (req) => {
          const user = await resolveAccountSession(req);
          if (++checked !== at) return user;
          f.restoring(() => "replacement");
          if (loss === "expiry") throw new UnauthorizedError();
          return { ...user, sessionId: "different" };
        });
      });
      const response = await send();
      expect(invoked).toBe(2);
      expect(checked).toBe(2);
      expect(response.status).toBe(baseline.status);
      expect(response.headers.get("cache-control")).toBe(baseline.headers.get("cache-control"));
      expect(await response.json()).toEqual(body);
      f.during(() => {});
      f.checking(resolveAccountSession);
      f.restoring((real) => real);
      expect(rowKeys(await f.records())).toEqual(["r00"]);
    }
    expect(await f.op("collectionDelete", request)).toEqual(ok({ saved: {} }));
  },
);

it("does not expose a delete result if permission disappears only at finalization", async () => {
  const f = await phone();
  const request = deleteRequest(await historyOf(f));
  let invokes = 0,
    checks = 0;
  f.during(() => {
    if (++invokes !== 2) return;
    f.checking(async (req) => {
      const user = await resolveAccountSession(req);
      if (++checks === 2) {
        f.describing((description) => ({
          ...description,
          operations: description.operations.filter((op) => op.kind !== "delete"),
        }));
        f.restoring(() => "other");
      }
      return user;
    });
  });
  expect(await f.op("collectionDelete", request)).toEqual(notFound);
  expect(checks).toBe(2);
  f.checking(resolveAccountSession);
  f.describing((description) => description);
  f.restoring((real) => real);
  expect(rowKeys(await f.records())).toEqual(["r00"]);
});

it("guards delete against a restore immediately before invocation", async () => {
  const f = await phone();
  const request = deleteRequest(await historyOf(f));
  f.during(() => f.restoring(() => "other"));
  expect(await f.op("collectionDelete", request)).toEqual(ok({ historyChanged: true }));
  expect(rowKeys(await f.records())).toEqual(["r00", "r01"]);
});

it.each(["history", "access", "session"] as const)(
  "rechecks %s after delete commits",
  async (loss) => {
    const f = await phone();
    const request = deleteRequest(await historyOf(f));
    let calls = 0;
    f.during(() => {
      if (++calls !== 2) return;
      f.restoring(() => "other");
      if (loss === "access") f.showOnPhone(false);
      if (loss === "session") revoked.add("phone-1");
    });
    const result = await f.op("collectionDelete", request);
    if (loss === "session") expect(result.status).toBe(401);
    else expect(result).toEqual(loss === "history" ? ok({ historyChanged: true }) : notFound);
    revoked.clear();
    f.showOnPhone(true);
    expect(rowKeys(await f.records())).toEqual(["r00"]);
  },
);

it("reports only this table's saved creates and checks access again before answering", async () => {
  const f = await phone();
  const query = { datasetId: DATASET, tableId: GUESTS, idempotencyKey: id(110) };
  const check = (extra = {}) => f.op("collectionSaved", { ...query, ...extra });
  expect(await check()).toEqual(ok({ saved: false }));
  expect((await addGuest(f)).status).toBe(200);
  expect(await check()).toEqual(ok({ saved: true }));
  expect(await check({ tableId: PEOPLE })).toEqual(ok({ saved: false }));
  await edit(f);
  expect(await check({ tableId: PEOPLE, idempotencyKey: id(100) })).toEqual(ok({ saved: false }));
  expect(await f.op("collectionSaved", query, "intruder:phone-2:phone")).toEqual(notFound);
  expect((await check({ callerKey: "owner" })).status).toBe(400);
  f.during(() => f.showOnPhone(false));
  expect(await check()).toEqual(notFound);
  f.showOnPhone(true);
  f.during(() => {});
  f.host.archiveDataset(owner, scope);
  expect(await check()).toEqual(notFound);
});

async function changeOperations(
  f: Awaited<ReturnType<typeof phone>>,
  operations: DatasetDefinition["operations"],
) {
  const changed = { ...definition, operations };
  const source = generateDatasetOperations(changed);
  const next = describeDatasetRevision({
    definition: changed,
    revision: 2,
    schemaSql,
    operationSource: source,
  });
  const preview = await f.host.prepareMigration(owner, {
    workspaceId: scope.workspaceId,
    revision: next,
    schemaSql,
    operationSource: source,
    migrationSql: "SELECT 1;",
    expected: f.host.approvedArtifacts(owner, scope).cursor,
  });
  await f.host.approveMigration(owner, {
    ...scope,
    candidateId: preview.candidateId,
    checkpointSha256: preview.checkpointSha256,
  });
}

it("classifies old keys by the saved rules even if an edit name now creates records and a create is gone", async () => {
  const f = await phone();
  expect((await edit(f)).body.result).toHaveProperty("saved");
  expect((await addGuest(f)).body.result).toHaveProperty("saved");
  const operations = definition.operations
    .filter((op) => op.operationId !== GUEST_CREATE)
    .map((op) =>
      op.operationId === CREATE
        ? { ...op, name: "edit" }
        : op.operationId === EDIT
          ? { ...op, name: "create" }
          : op,
    );
  await changeOperations(f, operations);
  const query = (tableId: string, key: number) =>
    f.op("collectionSaved", { datasetId: DATASET, tableId, idempotencyKey: id(key) });
  expect(await query(PEOPLE, 100)).toEqual(ok({ saved: false }));
  expect(await query(GUESTS, 110)).toEqual(ok({ saved: true }));
  // Remove only the old revision from this disposable fixture. Unknown is never a negative receipt.
  f.storage.db
    .prepare(
      "DELETE FROM dohc_dataset_catalog_history WHERE workspace_id=? AND dataset_id=? AND json_extract(revision_json,'$.revisionSha256')=?",
    )
    .run(scope.workspaceId, DATASET, revision.revisionSha256);
  expect((await query(GUESTS, 110)).status).not.toBe(200);
});

it.each(["history", "rules"])(
  "refuses a waiting first request after a %s refusal on retry",
  async (reason) => {
    const f = await phone();
    const history = await historyOf(f);
    let waiting!: () => void, release!: () => void;
    const started = new Promise<void>((resolve) => {
      waiting = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.beforeInvoke(() => {
      waiting();
      return held;
    });
    const first = addGuest(f, { history });
    await started;
    f.beforeInvoke();
    try {
      if (reason === "history") f.restoring(() => "restored");
      else
        await changeOperations(
          f,
          definition.operations.map((op) =>
            op.operationId === GUEST_CREATE ? { ...op, name: "registerGuest" } : op,
          ),
        );
      expect(await addGuest(f, { history })).toEqual(ok({ [reason + "Changed"]: true }));
    } finally {
      release();
    }
    expect(await first).toEqual(ok({ [reason + "Changed"]: true }));
    expect(await guests(f)).toHaveLength(0);
    expect(
      await f.op("collectionSaved", {
        datasetId: DATASET,
        tableId: GUESTS,
        idempotencyKey: id(110),
      }),
    ).toEqual(ok({ saved: false }));
  },
);

it("names a list's history the same way for its description and its records", async () => {
  const f = await phone();
  const before = await historyOf(f);
  expect(before).toMatch(/^[0-9a-f]{64}$/);
  expect((await f.records()).body.result).toMatchObject({ status: "ready", history: before });
  await edit(f);
  expect(await historyOf(f), "a saved change keeps it").toBe(before);
  f.restoring(() => "restored");
  const after = await historyOf(f);
  expect(after).toMatch(/^[0-9a-f]{64}$/);
  expect(after).not.toBe(before);
  expect((await f.records()).body.result).toMatchObject({ history: after });
});

it("never answers records under a history that changed while it read them", async () => {
  const f = await phone();
  let restored = false;
  f.restoring((real) => (restored ? "restored" : real));
  expect(await historyOf(f)).toMatch(/^[0-9a-f]{64}$/);
  f.during(() => (restored = true));
  const answer = await f.records();
  if (answer.status === 200)
    expect(answer.body.result).toMatchObject({ history: await historyOf(f) });
  else expect(answer).toEqual(notFound);
});

it("saves a change sent for the list's history, and one from a phone that names none", async () => {
  const f = await phone();
  const history = await historyOf(f);
  expect(await edit(f, { history })).toEqual(
    ok({ saved: { version: 2, priorValue: "Person r01" } }),
  );
  expect(await edit(f, { history }), "its retry").toEqual(
    ok({ saved: { version: 2, priorValue: "Person r01" } }),
  );
  expect(await edit(f, { value: "Mia", expectedVersion: 2, idempotencyKey: id(101) })).toEqual(
    ok({ saved: { version: 3, priorValue: "Maya" } }),
  );
  expect((await addGuest(f, { history })).body.result).toHaveProperty("saved");
  expect((await addGuest(f, { idempotencyKey: id(111) })).body.result).toHaveProperty("saved");
  expect(await guests(f)).toHaveLength(2);
});

it.each(["collectionEdit", "collectionCreate"])(
  "%s never saves after the list was restored, wherever that lands",
  async (operation) => {
    // The list is restored after the first, second, ... check. The host checks again once the change has committed, so
    // from there on the change is in the list as it was before the restore.
    const wrote: boolean[] = [];
    for (let checks = 0; checks < 16; checks += 1) {
      const f = await phone();
      const history = await historyOf(f);
      let seen = 0;
      f.restoring((real) => (seen++ < checks ? real : "restored"));
      const answer =
        operation === "collectionEdit"
          ? await edit(f, { history })
          : await addGuest(f, { history });
      const written = (await r01(f)).version === 2 || (await guests(f)).length === 1;
      if (Object.hasOwn(answer.body.result as object, "saved")) {
        expect(written).toBe(true);
        const before = wrote.indexOf(true) < 0 ? wrote.length : wrote.indexOf(true);
        expect(before, "checked on arrival, at admission and in the commit").toBeGreaterThan(2);
        expect(wrote.slice(before).every(Boolean)).toBe(true);
        return;
      }
      expect(answer).toEqual(ok({ historyChanged: true }));
      wrote.push(written);
    }
    expect.unreachable("the change never saved");
  },
  90_000,
);

it("doesn't tell someone who lost access that the list was restored", async () => {
  const f = await phone();
  await historyOf(f);
  f.describing((description) => {
    f.showOnPhone(false);
    return description;
  });
  expect(await edit(f, { history: "0".repeat(64) })).toEqual(notFound);
});

it("refuses a history it can't read", async () => {
  const f = await phone();
  for (const history of ["", "x", 1, null])
    expect((await edit(f, { history })).status, String(history)).toBe(400);
  expect((await r01(f)).version).toBe(1);
});

it("opens a Collection's work links for its owner", async () => {
  const f = await phone();
  const table = "C".repeat(43),
    record = "R".repeat(43);
  const references = [
    {
      reference: table,
      target: { kind: "transactionalCollection", datasetId: DATASET, tableId: PEOPLE },
      createdAtMs: 1,
    },
    {
      reference: record,
      target: { kind: "transactionalRecord", datasetId: DATASET, tableId: PEOPLE, recordId: "r01" },
      createdAtMs: 1,
    },
  ] as const;
  const datasetAccess = await prepareWorkReferenceRegistration(f.storage, {
    workspaceId: "w",
    userId: "owner",
    references,
  });
  f.storage.appendLogBatch({
    workspaceId: "w",
    originId: "reference-probe",
    ops: [],
    workReferences: { userId: "owner", references, datasetAccess },
  });
  const links = async (as?: string) => {
    const answer = await f.op("workReferences", { references: [table, record] }, as);
    expect(answer.status).toBe(200);
    return PHONE_READS.workReferences.parse(answer.body.result).references;
  };
  const place = (tableId: string, recordId?: string | number) =>
    canvasReferences(f, "owner", "w", [
      {
        id: "card",
        bounds: { x: 0, y: 0, width: 748, height: 470 },
        source: { kind: "table", datasetId: DATASET, tableId, recordId },
      },
    ]);
  expect(await place(NOTES)).toBeNull();
  expect(await place(id(999))).toBeNull();
  expect(await place(NOTES, "r01")).toBeNull();
  expect(await place(PEOPLE, "missing")).toBeNull();
  const pinned = await place(PEOPLE, "r01");
  expect(pinned?.references.get("card")).toBe(record);
  expect(pinned?.current()).toBe(true);
  const placed = await place(PEOPLE);
  expect(placed?.references.get("card")).toBe(table);
  expect(placed?.current()).toBe(true);
  const people = { kind: "collection", datasetId: DATASET, tableId: PEOPLE };
  expect(await links()).toEqual({ [table]: people, [record]: people });
  const widgets = async () => {
    const answer = await f.op("workReferences", { references: [record, table], canvas: true });
    expect(answer.status).toBe(200);
    return PHONE_READS.workReferences.parse(answer.body.result).references;
  };
  const cards = await widgets();
  const shop = cards[table];
  expect(shop).toEqual({ ...people, name: "People" });
  expect(cards[record]).toEqual({ ...shop, kind: "record", recordId: "r01" });
  if (shop?.kind !== "collection") throw Error("Missing Shop list");
  expect(await edit(f, { datasetId: shop.datasetId, tableId: shop.tableId })).toMatchObject(
    ok({ saved: { version: 2 } }),
  );
  expect(await widgets()).toEqual(cards);
  const fair = cards[record];
  if (fair?.kind !== "record") throw Error("Missing Fair record");
  const reopened = await f.op("collectionRecords", {
    datasetId: fair.datasetId,
    tableId: fair.tableId,
    recordId: fair.recordId,
  });
  expect(reopened.body.result).toMatchObject({
    rows: [{ version: 2, values: { [NAME]: "Maya" } }],
  });
  // The table is still visible, but this phone's operation can't look up a single record.
  f.describing((description) => ({
    ...description,
    operations: description.operations.map((op) =>
      op.operationId === READ ? { ...op, fieldIds: [NAME] } : op,
    ),
  }));
  expect(await widgets()).toEqual({ [table]: shop, [record]: null });
  expect(await place(PEOPLE, "r01")).toBeNull();
  f.describing((description) => description);
  // A Collection whose file is gone opens for nobody.
  pushFile(f.storage, "dataset", collectionFile, null);
  expect(await widgets()).toEqual({ [table]: null, [record]: null });
  expect(await place(PEOPLE, "r01")).toBeNull();
  expect(await links()).toEqual({ [table]: null, [record]: null });
});

it("opens a record whose generated key is hidden from the phone's field list", async () => {
  const f = await phone([]);
  await addGuest(f);
  const [recordId] = await guests(f);
  expect(recordId).toBeTruthy();
  const address = { datasetId: DATASET, tableId: GUESTS, recordId };
  const placed = await canvasReferences(f, "owner", "w", [
    {
      id: "guest",
      bounds: { x: 0, y: 0, width: 360, height: 280 },
      source: { kind: "table", ...address },
    },
  ]);
  const reference = placed!.references.get("guest")!;
  const answer = await f.op("workReferences", { references: [reference], canvas: true });
  expect(answer.body.result).toEqual({
    ok: true,
    references: { [reference]: { kind: "record", ...address, name: "Guests" } },
  });
  expect((await f.op("collectionRecords", address)).body.result).toMatchObject({
    rows: [{ id: recordId, values: { [GUEST_NAME]: "Maya" } }],
  });
});

async function designDecisions(custom: "generated" | "lookalike" | "actions") {
  const f = await phone([], { empty: true });
  const decisions: DatasetDefinition = {
    ...definition,
    tables: [
      {
        tableId: PEOPLE,
        name: "Design decisions",
        sqlName: "decisions",
        primaryKey: "id",
        fields: [
          {
            fieldId: KEY,
            name: "ID",
            sqlColumn: "id",
            type: "number",
            required: true,
            unique: true,
          },
          {
            fieldId: NAME,
            name: "Decision",
            sqlColumn: "decision",
            type: "text",
            required: true,
            unique: false,
          },
        ],
      },
    ],
    operations: definition.operations
      .filter((op) => op.tableId === PEOPLE)
      .map((op) => ({
        ...op,
        fieldIds: op.fieldIds.filter((field) => field === KEY || field === NAME),
      })),
  };
  const schemaSql =
    'CREATE TABLE decisions(id INTEGER PRIMARY KEY NOT NULL, decision TEXT NOT NULL, "_record_version" INTEGER NOT NULL DEFAULT 1) STRICT;';
  if (custom === "actions")
    decisions.operations.push({
      operationId: id(88),
      tableId: PEOPLE,
      kind: "action",
      name: "review",
      label: "Review",
      access: "owner",
      readOnly: true,
      fieldIds: [],
    });
  const operationSource =
    custom === "actions"
      ? operationSourceToApprove(
          {
            definition: decisions,
            schemaSql,
            operationSource: "globalThis.operations = { review() { return null; } };",
          },
          null,
        )
      : generateDatasetOperations(decisions) + (custom === "lookalike" ? "\n// custom reader" : "");
  const approved = describeDatasetRevision({
    definition: decisions,
    revision: 1,
    schemaSql,
    operationSource,
  });
  await f.host.activate(owner, {
    ...scope,
    revision: approved,
    schemaSql,
    operationSource,
    capacityBytes: 1024 * 1024,
  });
  const revisionSha256 = approved.revisionSha256;
  const stamp = { ...scope, revision: 1, revisionSha256 };
  for (const [key, text] of ["Move search", "Keep toolbar"].entries())
    await f.host.invoke(owner, {
      ...stamp,
      operationId: CREATE,
      input: { values: { [KEY]: key, [NAME]: text } },
      idempotencyKey: id(200 + key),
    });
  return { f, stamp };
}

it("requires the host's record proof even when the phone can read a custom table", async () => {
  const { f } = await designDecisions("lookalike");
  const address = { kind: "table" as const, datasetId: DATASET, tableId: PEOPLE };
  const pin = (recordId?: number) =>
    canvasReferences(f, "owner", "w", [
      {
        id: "work",
        bounds: { x: 0, y: 0, width: 360, height: 280 },
        source: { ...address, recordId },
      },
    ]);
  expect((await pin())?.current()).toBe(true);
  expect(await pin(0)).toBeNull();
  const description = (await f.op("collection", { datasetId: DATASET })).body.result;
  expect(description).toMatchObject({ tables: [{ canRead: true }] });
  expect(description).not.toHaveProperty("tables.0.canPlaceRecords", true);
});

async function shortlist(change?: "authored" | "missing key") {
  const f = await phone([], { empty: true });
  const read = (file: string) =>
    readFile(new URL("../../../examples/shortlist/list/" + file, import.meta.url), "utf8");
  const descriptorPath = "shortlist/list/dataset.json";
  const text = await read("dataset.json");
  const definition = parseDatasetDefinition(JSON.parse(text), { descriptorPath });
  const { datasetId } = definition;
  const table = definition.tables.find((t) => t.sqlName === "plans")!;
  const { tableId } = table;
  const field = (column: string) =>
    table.fields.find((f) => f.type !== "button" && f.sqlColumn === column)!.fieldId;
  const first = definition.operations.find((op) => op.name === "decisions")!;
  if (change === "missing key") {
    definition.operations.push({ ...first, name: "alsoRead", operationId: id(90) });
    first.fieldIds = first.fieldIds.filter((key) => key !== field("id"));
  }
  const schemaSql = await read("schema.sql");
  let source = await read("operations.js");
  if (change === "authored")
    source += `\nglobalThis.operations.decisions = () => ({rows:[{id:9,version:1,values:{"${field("id")}":9}}],nextCursor:null});`;
  const operationSource = operationSourceToApprove(
    { definition, schemaSql, operationSource: source },
    null,
  );
  const revision = describeDatasetRevision({ definition, revision: 1, schemaSql, operationSource });
  await f.host.activate(owner, {
    workspaceId: "w",
    revision,
    schemaSql,
    operationSource,
    capacityBytes: 1024 * 1024,
  });
  pushFile(f.storage, "shortlist", null, { path: descriptorPath, text });
  const address = { datasetId, tableId, recordId: 1 };
  const pin = (recordId: number | string) =>
    canvasReferences(f, "owner", "w", [
      {
        id: "plan",
        bounds: { x: 0, y: 0, width: 360, height: 280 },
        source: { kind: "table", ...address, recordId },
      },
    ]);
  const description = (await f.op("collection", { datasetId })).body.result;
  return { f, address, pin, description, field, revision };
}

it("pins and reopens Shortlist's Kyoto decision in the owner's home through its declared read", async () => {
  const { f, address, pin, description, field, revision } = await shortlist();
  const placed = await pin(1);
  expect(placed?.current()).toBe(true);
  expect(description).toHaveProperty("tables.0.canPlaceRecords", true);
  expect(description).not.toHaveProperty("tables.1.canPlaceRecords", true);
  expect(await pin("1")).toBeNull();
  expect(await pin(2)).toBeNull();
  const reference = placed!.references.get("plan")!;
  const open = async () =>
    (await f.op("workReferences", { references: [reference], canvas: true })).body.result;
  expect(await open()).toEqual({
    ok: true,
    references: { [reference]: { kind: "record", ...address, name: "Decisions" } },
  });
  const read = async () => (await f.op("collectionRecords", address)).body.result;
  const row = await read();
  expect(row).toMatchObject({
    rows: [
      {
        id: 1,
        version: 1,
        values: {
          [field("title")]: "A rainy day in Kyoto",
          [field("id")]: 1,
        },
      },
    ],
  });
  expect(
    await edit(f, {
      ...address,
      fieldId: field("follow_up"),
      revisionSha256: revision.revisionSha256,
      history: (row as { history: string }).history,
      value: "Take the bus",
    }),
  ).toMatchObject(ok({ saved: { version: 2 } }));
  expect(placed?.current()).toBe(false);
  expect((await pin(1))?.references.get("plan")).toBe(reference);
  expect(await read()).toMatchObject({
    rows: [{ version: 2, values: { [field("follow_up")]: "Take the bus" } }],
  });
  expect(
    await f.storage.resolveWorkReference({
      reference,
      reader: { kind: "user", userId: "owner", grantId: "g" },
    }),
  ).toEqual({ status: "unavailable" });
  const fresh = await pin(1);
  expect(fresh?.current()).toBe(true);
  f.storage.db
    .prepare("UPDATE sync_relay_workspaces SET owner_user_id='other' WHERE workspace_id='w'")
    .run();
  expect(fresh?.current()).toBe(false);
  expect(await pin(1)).toBeNull();
});

it.each(["authored", "missing key"] as const)(
  "rejects a Shortlist lookalike (%s) even with another readable row or operation",
  async (change) => {
    const { f, address, pin, description } = await shortlist(change);
    expect(description).toHaveProperty("tables.0.canRead", true);
    expect(description).not.toHaveProperty("tables.0.canPlaceRecords", true);
    const target = {
      kind: "transactionalRecord" as const,
      ...address,
      recordId: change === "authored" ? 9 : 1,
    };
    expect(await pin(target.recordId)).toBeNull();
    const proof = await f.storage.workReferenceDatasetAccess!({
      workspaceId: "w",
      userId: "owner",
      target,
    });
    expect(proof?.() ?? false).toBe(false);
  },
);

it("invalidates a Shortlist placement on a new history even at the same data revision", async () => {
  const { f, pin, address } = await shortlist();
  const held = await pin(1);
  expect(held?.current()).toBe(true);
  f.storage.db
    .prepare(
      "UPDATE dohc_dataset_journals SET host_epoch=? WHERE workspace_id='w' AND dataset_id=?",
    )
    .run(id(91), address.datasetId);
  expect(held?.current()).toBe(false);
});

it("keeps a mixed Collection's records private even when a named editor can read the table", async () => {
  const { f, stamp } = await designDecisions("actions");
  const grantId = id(403);
  seedNamedShare(f.storage, {
    shareId: id(404),
    workspaceId: "w",
    granterUserId: "owner",
    selectorJson: JSON.stringify({ paths: ["registrations"], versionId: null }),
    createdAtMs: 1,
    grantId,
    principalUserId: "ben",
    access: "edit",
  });
  f.host.setDataGrant(owner, {
    ...scope,
    grantId,
    grant: {
      operationIds: [READ],
      discover: true,
      revision: 1,
      revisionSha256: stamp.revisionSha256,
    },
  });
  const reader = { kind: "user" as const, userId: "ben", grantId };
  const named = { kind: "named" as const, workspaceId: "w", userId: "ben", grantId };
  expect(
    (
      await f.host.invoke(named, {
        ...stamp,
        operationId: READ,
        input: { limit: 1 },
        idempotencyKey: id(405),
      })
    ).result,
  ).toMatchObject({ rows: [{ id: 0 }] });
  const target = {
    kind: "transactionalRecord" as const,
    datasetId: DATASET,
    tableId: PEOPLE,
    recordId: 0,
  };
  const { reference } = await f.storage.makeWorkReference({
    workspaceId: "w",
    reader: { kind: "user", userId: "owner" },
    target,
    createdAtMs: 1,
  });
  const identityKey = "k".repeat(32);
  expect(await f.storage.resolveWorkReference({ reference, reader, identityKey })).toEqual({
    status: "unavailable",
  });
  expect(
    (await f.storage.listWorkReferences({ workspaceId: "w", reader, identityKey })).references,
  ).toEqual([]);
  await expect(
    f.storage.makeWorkReference({ workspaceId: "w", reader, target, createdAtMs: 2 }),
  ).rejects.toMatchObject({ code: "not_found" });
});

it.each(["generated", "actions"] as const)(
  "edits decision zero beside a screenshot through the same list and history (%s)",
  editPinnedDecision,
);

async function editPinnedDecision(custom: "generated" | "actions") {
  const { f, stamp } = await designDecisions(custom);
  const { revisionSha256 } = stamp;
  const path = "mockup.png";
  pushFile(f.storage, "mockup", null, { path, text: "screenshot" });
  const layout = { ...newCanvas("Review"), roomId: "review" };
  const address = { datasetId: DATASET, tableId: PEOPLE };
  const addition = (recordId: string | number) => ({
    id: id(302),
    bounds: { x: 560, y: 0, width: 360, height: 280 },
    source: { kind: "table" as const, ...address, recordId },
  });
  const input = ArrangeCanvas.parse({
    id: layout.id,
    roomId: layout.roomId,
    channelName: layout.channelName,
    objectId: "layout",
    requestId: id(303),
    changes: [],
    additions: [
      {
        id: id(301),
        bounds: { x: 0, y: 0, width: 530, height: 490 },
        source: { kind: "file", path, objectId: "mockup" },
      },
      addition(0),
    ],
  });
  const placed = await canvasReferences(f, "owner", "w", input.additions);
  expect(placed?.current()).toBe(true);
  const saved = arrangeCanvas(layout, input, placed!.references);
  const reference = saved.cards[1]!.reference;
  expect(print(saved)).not.toContain("recordId");
  const pin = (recordId: string | number) =>
    canvasReferences(f, "owner", "w", [addition(recordId)]);
  expect((await pin(0))?.references.get(id(302))).toBe(reference);
  const other = (await pin(1))?.references.get(id(302));
  expect(other).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(other).not.toBe(reference);
  expect(await pin("1")).toBeNull();
  const open = async () => {
    const answer = await f.op("workReferences", { references: [reference], canvas: true });
    return PHONE_READS.workReferences.parse(answer.body.result).references[reference];
  };
  const destination = await open();
  expect(destination).toEqual({
    kind: "record",
    ...address,
    name: "Design decisions",
    recordId: 0,
  });
  if (destination?.kind !== "record") throw Error("Missing decision");
  const { datasetId, tableId, recordId } = destination;
  const target = { datasetId, tableId, recordId };
  const history = await historyOf(f);
  const read = () => f.op("collectionRecords", target);
  expect((await read()).body.result).toMatchObject({
    history,
    rows: [{ id: 0, version: 1, values: { [NAME]: "Move search" } }],
  });
  const change = { ...target, history, revisionSha256, value: "Keep search on top" };
  expect(await edit(f, change)).toEqual(ok({ saved: { priorValue: "Move search", version: 2 } }));
  expect((await edit(f, { ...change, idempotencyKey: id(304) })).body.result).toMatchObject({
    refused: { code: "stale_record" },
  });
  const expected = { id: 0, version: 2, values: { [NAME]: change.value } };
  expect((await read()).body.result).toMatchObject({ history, rows: [expected] });
  const list = { rows: [expected, { id: 1, version: 1, values: { [NAME]: "Keep toolbar" } }] };
  expect((await f.records()).body.result).toMatchObject(list);
  const desktop = await f.host.invoke(owner, {
    ...stamp,
    operationId: READ,
    input: { limit: 2 },
    idempotencyKey: id(305),
  });
  expect(desktop.result).toMatchObject(list);
  const pending = await pin(0);
  expect(pending?.references.get(id(302))).toBe(reference);
  expect(
    await f.op("collectionDelete", {
      ...deleteRequest(history),
      ...target,
      revisionSha256,
      expectedVersion: 2,
    }),
  ).toEqual(ok({ saved: {} }));
  expect(pending?.current()).toBe(false);
  expect(await open()).toBeNull();
  expect(await pin(0)).toBeNull();
  expect((await read()).body.result).toMatchObject({ rows: [] });
}

it("keeps an owner's pinned record private when a named editor receives the canvas folder", async () => {
  const f = await phone(["1"]);
  const pin = (recordId: string | number, user = "owner") =>
    canvasReferences(f, user, "w", [
      {
        id: "card",
        bounds: { x: 0, y: 0, width: 360, height: 280 },
        source: { kind: "table", datasetId: DATASET, tableId: PEOPLE, recordId },
      },
    ]);
  const reference = (await pin("1"))!.references.get("card")!;
  expect(await pin(1)).toBeNull();
  const folder = "canvas-" + id(402);
  seedNamedShare(f.storage, {
    shareId: id(400),
    workspaceId: "w",
    granterUserId: "owner",
    selectorJson: JSON.stringify({ paths: [folder], versionId: null }),
    createdAtMs: 1,
    grantId: id(401),
    principalUserId: "ben",
    access: "edit",
  });
  const reader = { kind: "user" as const, userId: "ben", grantId: id(401) };
  const identityKey = "k".repeat(32);
  expect(await f.storage.resolveWorkReference({ reference, reader, identityKey })).toEqual({
    status: "unavailable",
  });
  expect(
    (await f.storage.listWorkReferences({ workspaceId: "w", reader, identityKey })).references,
  ).toEqual([]);
  const args = { references: [reference], canvas: true };
  expect(await f.op("workReferences", args, "ben:phone-2:phone")).toEqual(notFound);
  expect(await pin("1", "ben")).toBeNull();
  expect(await edit(f, { recordId: "1" }, "ben:phone-2:phone")).toEqual(notFound);
  expect((await f.op("workReferences", args, "owner:device:desktop")).body.result).toEqual({
    ok: true,
    references: { [reference]: null },
  });
  f.showOnPhone(false);
  expect(await f.op("workReferences", args)).toEqual(notFound);
});

it("resolves cross-dataset relation labels and enforces visibility on the target dataset", async () => {
  const TARGET_DS = id(500),
    ACCOUNTS = id(501),
    ACC_ID = id(502),
    ACC_NAME = id(503),
    ACC_READ = id(504),
    ACC_CREATE = id(505);
  const targetDef: DatasetDefinition = {
    formatVersion: 1,
    datasetId: TARGET_DS,
    name: "Accounts",
    schemaPath: "accounts/schema.sql",
    operationsPath: "accounts/operations.js",
    tables: [
      {
        tableId: ACCOUNTS,
        name: "Accounts",
        sqlName: "accounts",
        primaryKey: "id",
        fields: [
          {
            fieldId: ACC_ID,
            name: "ID",
            sqlColumn: "id",
            type: "text",
            required: true,
            unique: true,
          },
          {
            fieldId: ACC_NAME,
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
        operationId: ACC_READ,
        name: "read",
        label: "Read",
        tableId: ACCOUNTS,
        kind: "read",
        access: "link",
        readOnly: true,
        fieldIds: [ACC_ID, ACC_NAME],
      },
      {
        operationId: ACC_CREATE,
        name: "create",
        label: "Create",
        tableId: ACCOUNTS,
        kind: "create",
        access: "owner",
        readOnly: false,
        fieldIds: [ACC_ID, ACC_NAME],
      },
    ],
  };
  const targetSql = `CREATE TABLE accounts(id TEXT PRIMARY KEY NOT NULL,name TEXT NOT NULL,"_record_version" INTEGER NOT NULL DEFAULT 1) STRICT;`;
  const targetSource = generateDatasetOperations(targetDef);
  const targetRev = describeDatasetRevision({
    definition: targetDef,
    revision: 1,
    schemaSql: targetSql,
    operationSource: targetSource,
  });
  const f = await phone(["r00"]);
  await f.host.activate(owner, {
    workspaceId: "w",
    revision: targetRev,
    schemaSql: targetSql,
    operationSource: targetSource,
    capacityBytes: 1024 * 1024,
  });
  const targetFile = {
    path: "accounts/dataset.json",
    text: JSON.stringify({ datasetId: TARGET_DS }),
  };
  pushFile(f.storage, "accounts-dataset", null, targetFile);
  await f.host.invoke(owner, {
    workspaceId: "w",
    datasetId: TARGET_DS,
    revision: 1,
    revisionSha256: targetRev.revisionSha256,
    operationId: ACC_CREATE,
    input: { values: { [ACC_ID]: "Person r00", [ACC_NAME]: "Globex Corp" } },
    idempotencyKey: id(510),
  });
  // Wire PEOPLE.NAME as a cross-dataset relation targeting TARGET_DS.ACCOUNTS.ACC_ID.
  let many = false;
  f.describing((desc) =>
    desc.datasetId !== DATASET
      ? desc
      : {
          ...desc,
          tables: desc.tables.map((t) =>
            t.tableId !== PEOPLE
              ? t
              : {
                  ...t,
                  fields: t.fields.map((field) =>
                    field.fieldId !== NAME || field.type === "button"
                      ? field
                      : {
                          ...field,
                          type: "relation" as const,
                          relation: {
                            datasetId: TARGET_DS,
                            tableId: ACCOUNTS,
                            fieldId: ACC_ID,
                            many,
                          },
                        },
                  ),
                },
          ),
        },
  );
  // Owner sees cross-dataset label and picker option.
  const ownerPage = await f.records();
  expect((ownerPage.body.result as { relations: unknown }).relations).toEqual({
    [NAME]: { '"Person r00"': "Globex Corp" },
  });
  expect((await byId(f, ["r00"])).body.result).toMatchObject({
    relations: { [NAME]: { '"Person r00"': "Globex Corp" } },
  });
  // A label that can't be looked up costs a batch only the records that need it.
  for (const [key, name] of [
    ["r01", ""],
    ["r02", "Person r02"],
  ])
    await f.host.invoke(owner, {
      ...scope,
      revision: 1,
      revisionSha256: revision.revisionSha256,
      operationId: CREATE,
      input: { values: { [KEY]: key!, [NAME]: name!, [PAID]: false, [EMAIL]: null } },
      idempotencyKey: key!,
    });
  let run = 0;
  const failing = (at: Record<number, Error>) => {
    run = 0;
    f.during(() => {
      const error = at[++run];
      if (error) throw error;
    });
  };
  const spent = new PersistentRuntimeError("worker_budget", "Too much work.");
  // Three records take six calls, and the labels' first page is the seventh.
  failing({ 7: spent });
  const paged = await byId(f, ["r00", "r01", "r02"]);
  expect(paged.body.result).toMatchObject({ status: "ready", unread: [] });
  expect(rowKeys(paged)).toEqual(["r01"]);
  // With that page refused, it looks up one key at a time. A failed one leaves the next untried.
  const long = new AppBackendRuntimeError({ code: "resource_limit", message: "Too long." });
  failing({ 7: long, 8: spent });
  const keyed = await byId(f, ["r00", "r01", "r02"]);
  expect(keyed.body.result).toMatchObject({ status: "ready", unread: ["r02"] });
  expect(rowKeys(keyed)).toEqual(["r01"]);
  failing({ 3: spent });
  expect((await byId(f, ["r00"])).status).toBe(503);
  failing({ 3: spent });
  const alone = { datasetId: DATASET, tableId: PEOPLE, recordId: "r00" };
  expect((await f.op("collectionRecords", alone)).status).toBe(503);
  // Nor does the answer name a left-out record's file, or a label only it links to.
  f.during(() => undefined);
  const file = (n: number) => `receipt-file-000${n}`;
  for (const n of [0, 1])
    f.storage.db
      .prepare(
        `INSERT INTO sync_relay_dataset_files(workspace_id,dataset_id,file_id,principal_key,app_id,retry_key,metadata,expires_at_ms,attached_revision,storage_bytes) VALUES ('w',?,?,'p','a',?,?,0,1,1)`,
      )
      .run(DATASET, file(n), file(n), JSON.stringify({ name: `Receipt ${n}.pdf` }));
  const links: Record<string, string[]> = { r00: ["Acme", "Globex", "Far"], r01: ["Acme"] };
  many = true;
  const real = f.host.invoke;
  const spy = vi.spyOn(f.host, "invoke").mockImplementation(async (auth, call) => {
    const { after, filters } = call.input as { after?: object; filters?: { value: string }[] };
    if (call.datasetId === DATASET) {
      const answer = await real(auth, call);
      const [row] = (answer.result as { rows: { values: Record<string, unknown> }[] }).rows;
      const key = filters![0]!.value;
      Object.assign(row!.values, { [NAME]: links[key]!, [RECEIPT]: file(key === "r00" ? 0 : 1) });
      return answer;
    }
    if (after) throw spent;
    const rows = ["Acme", "Globex"].map((name) => ({
      id: name,
      version: 1,
      values: { [ACC_ID]: name, [ACC_NAME]: `${name} Corp` },
    }));
    return { result: { rows, nextCursor: { id: "Globex", value: "Globex" } } } as never;
  });
  try {
    const kept = await byId(f, ["r00", "r01"]);
    expect(rowKeys(kept)).toEqual(["r01"]);
    expect(kept.body.result).toMatchObject({ unread: [] });
    const { files, relations } = kept.body.result as { files: object; relations: object };
    expect({ files, relations }).toEqual({
      files: { [file(1)]: "Receipt 1.pdf" },
      relations: { [NAME]: { '"Acme"': "Acme Corp" } },
    });
  } finally {
    spy.mockRestore();
    many = false;
  }
  // Losing access while labels resolve still refuses it all.
  run = 0;
  f.during(() => {
    if (++run !== 7) return;
    f.showOnPhone(false);
    throw spent;
  });
  expect(await byId(f, ["r00", "r01", "r02"])).toEqual(notFound);
  f.showOnPhone(true);
  f.during(() => undefined);
  for (const key of ["r01", "r02"])
    await f.host.invoke(owner, {
      ...scope,
      revision: 1,
      revisionSha256: revision.revisionSha256,
      operationId: REMOVE,
      input: { id: key, expectedVersion: 1 },
      idempotencyKey: `remove-${key}`,
    });
  expect(
    await f.op("collectionRelationOptions", { datasetId: DATASET, tableId: PEOPLE, fieldId: NAME }),
  ).toEqual(ok({ options: [{ value: "Person r00", label: "Globex Corp" }], nextCursor: null }));

  const related = () =>
    f.op("collectionRecords", {
      datasetId: DATASET,
      tableId: PEOPLE,
      filters: [{ fieldId: NAME, value: "Person r00" }],
    });
  expect(rowKeys(await related())).toEqual(["r00"]);
  let reads = 0;
  f.during(() => {
    if (++reads === 2) pushFile(f.storage, "accounts-dataset", targetFile, null);
  });
  expect(await related()).toEqual(notFound);
  f.during(() => undefined);
  pushFile(f.storage, "accounts-dataset", null, targetFile);
  // If TARGET_DS becomes invisible mid-read (after invoke), zero labels leak and options return 404.
  let targetCalls = 0;
  f.during(() => {
    if (++targetCalls === 4) pushFile(f.storage, "accounts-dataset", targetFile, null);
  });
  const midRevoked = await f.records();
  f.during(() => undefined);
  expect(midRevoked.status).toBe(200);
  expect((midRevoked.body.result as { relations: unknown }).relations).toEqual({});
  expect(JSON.stringify(midRevoked.body)).not.toContain("Globex");
  // While TARGET_DS's dataset.json is deleted (invisible), even the Owner gets zero target labels and 404 on options.
  const hiddenPage = await f.records();
  expect((hiddenPage.body.result as { relations: unknown }).relations).toEqual({});
  expect(JSON.stringify(hiddenPage.body)).not.toContain("Globex");
  expect(
    await f.op("collectionRelationOptions", { datasetId: DATASET, tableId: PEOPLE, fieldId: NAME }),
  ).toEqual(notFound);
});

const ATT_DS = id(90);
const ATT_TBL = id(91);
const ATT_ID = id(92);
const ATT_TITLE = id(93);
const ATT_FILE = id(94);
const ATT_CREATE = id(95);
const ATT_READ = id(96);
const ATT_EDIT = id(97);
const attDef: DatasetDefinition = {
  formatVersion: 1,
  datasetId: ATT_DS,
  name: "Expenses",
  schemaPath: "expenses/schema.sql",
  operationsPath: "expenses/operations.js",
  tables: [
    {
      tableId: ATT_TBL,
      name: "Items",
      sqlName: "items",
      primaryKey: "id",
      fields: [
        {
          fieldId: ATT_ID,
          name: "ID",
          sqlColumn: "id",
          type: "text",
          required: true,
          unique: true,
        },
        {
          fieldId: ATT_TITLE,
          name: "Title",
          sqlColumn: "title",
          type: "text",
          required: true,
          unique: false,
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
      operationId: ATT_CREATE,
      name: "createItem",
      label: "Create",
      tableId: ATT_TBL,
      kind: "create",
      access: "owner",
      readOnly: false,
      fieldIds: [ATT_ID, ATT_TITLE, ATT_FILE],
    },
    {
      operationId: ATT_READ,
      name: "readItems",
      label: "Read",
      tableId: ATT_TBL,
      kind: "read",
      access: "link",
      readOnly: true,
      fieldIds: [ATT_ID, ATT_TITLE, ATT_FILE],
    },
    {
      operationId: ATT_EDIT,
      name: "editItem",
      label: "Edit",
      tableId: ATT_TBL,
      kind: "edit",
      access: "link",
      readOnly: false,
      fieldIds: [ATT_TITLE, ATT_FILE],
      reversible: true,
    },
  ],
};
const attSql =
  'CREATE TABLE items(id TEXT PRIMARY KEY NOT NULL,title TEXT NOT NULL,receipt TEXT,"_record_version" INTEGER NOT NULL DEFAULT 1) STRICT;';
const attSrc = generateDatasetOperations(attDef);
const attRev = describeDatasetRevision({
  definition: attDef,
  revision: 1,
  schemaSql: attSql,
  operationSource: attSrc,
});

/** Expenses, whose Items each have a Receipt file, with one record `exp-1` and no receipt yet. */
async function attachments() {
  const f = await phone([]);
  await f.host.activate(owner, {
    workspaceId: "w",
    revision: attRev,
    schemaSql: attSql,
    operationSource: attSrc,
    capacityBytes: 32 * 1024 * 1024,
  });
  pushFile(f.storage, "att-dataset", null, {
    path: "expenses/dataset.json",
    text: JSON.stringify({ datasetId: ATT_DS }),
  });
  await f.host.invoke(owner, {
    workspaceId: "w",
    datasetId: ATT_DS,
    revision: 1,
    revisionSha256: attRev.revisionSha256,
    operationId: ATT_CREATE,
    input: { values: { [ATT_ID]: "exp-1", [ATT_TITLE]: "Flight", [ATT_FILE]: null } },
    idempotencyKey: "seed-exp-1",
  });
  return f;
}
const attachmentMeta = (file: {
  idempotencyKey: string;
  name: string;
  contentType: string;
  byteLength: number;
}) => ({
  datasetId: ATT_DS,
  tableId: ATT_TBL,
  fieldId: ATT_FILE,
  revision: 1,
  revisionSha256: attRev.revisionSha256,
  ...file,
});
/** A body that arrives in `parts`, running `before(n)` as part n is asked for. */
function arriving(parts: Uint8Array[], before: (n: number) => void = () => undefined) {
  let n = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (n === parts.length) return controller.close();
      before(n);
      controller.enqueue(parts[n++]!);
    },
  });
}

it("uploads, attaches, and downloads Collection attachments for the Owner, enforces 100 MiB cap, rejects forged operationId, and revokes on row change", async () => {
  const f = await attachments();

  const desc = await f.op("collection", { datasetId: ATT_DS });
  expect(desc.status).toBe(200);
  expect(
    (
      desc.body.result as {
        tables: Array<{ fields: Array<{ fieldId: string; editable: boolean }> }>;
      }
    ).tables[0]!.fields.find((item) => item.fieldId === ATT_FILE)?.editable,
  ).toBe(true);

  const pdfBytes = new TextEncoder().encode("%PDF-1.7\nreceipt\n");
  const uploadMeta = attachmentMeta({
    idempotencyKey: id(210),
    name: "flight.pdf",
    contentType: "application/pdf",
    byteLength: pdfBytes.byteLength,
  });
  const up1 = await f.upload(uploadMeta, pdfBytes);
  expect(up1.status).toBe(200);
  const file1 = up1.body.result as { file: { fileId: string; name: string }; replayed: boolean };
  expect(file1.replayed).toBe(false);
  expect(file1.file.name).toBe("flight.pdf");

  const upReplay = await f.upload(uploadMeta, pdfBytes);
  expect(upReplay.status).toBe(200);
  expect(upReplay.body.result).toMatchObject({
    file: { fileId: file1.file.fileId, name: "flight.pdf" },
    replayed: true,
  });

  const upConflict = await f.upload(uploadMeta, new TextEncoder().encode("%PDF-1.7\nreceipT\n"));
  expect(upConflict.status).toBe(409);

  // Refused from what it declares, before a byte is read.
  const overCap = await f.upload(
    { ...uploadMeta, idempotencyKey: id(211), byteLength: 100 * 1024 * 1024 + 1 },
    new Uint8Array(1),
  );
  expect(overCap.status).toBe(413);

  expect(
    await f.op("collectionEdit", {
      datasetId: ATT_DS,
      tableId: ATT_TBL,
      recordId: "exp-1",
      fieldId: ATT_FILE,
      value: file1.file.fileId,
      expectedVersion: 1,
      revision: 1,
      revisionSha256: attRev.revisionSha256,
      idempotencyKey: id(212),
    }),
  ).toEqual(ok({ saved: { version: 2, priorValue: null } }));

  const ownerRead = await f.opRaw("collectionAttachmentRead", {
    datasetId: ATT_DS,
    tableId: ATT_TBL,
    recordId: "exp-1",
    fieldId: ATT_FILE,
    fileId: file1.file.fileId,
  });
  expect(ownerRead.status).toBe(200);
  expect(ownerRead.headers.get("content-type")).toBe("application/octet-stream");
  expect(ownerRead.headers.get("x-content-type-options")).toBe("nosniff");
  expect(ownerRead.headers.get("cache-control")).toBe("private, no-store");
  expect(new Uint8Array(await ownerRead.arrayBuffer())).toEqual(pdfBytes);

  const forged = await f.op("collectionAttachmentRead", {
    datasetId: ATT_DS,
    tableId: ATT_TBL,
    recordId: "exp-1",
    fieldId: ATT_FILE,
    fileId: file1.file.fileId,
    operationId: ATT_EDIT,
  });
  expect(forged.status).toBe(400);

  const svgBytes = new TextEncoder().encode(
    '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
  );
  const svgUp = await f.upload(
    attachmentMeta({
      idempotencyKey: id(213),
      name: "diagram.svg",
      contentType: "image/svg+xml",
      byteLength: svgBytes.byteLength,
    }),
    svgBytes,
  );
  expect(svgUp.status).toBe(200);
  const svgFileId = (svgUp.body.result as { file: { fileId: string } }).file.fileId;
  expect(
    await f.op("collectionEdit", {
      datasetId: ATT_DS,
      tableId: ATT_TBL,
      recordId: "exp-1",
      fieldId: ATT_FILE,
      value: svgFileId,
      expectedVersion: 2,
      revision: 1,
      revisionSha256: attRev.revisionSha256,
      idempotencyKey: id(214),
    }),
  ).toEqual(ok({ saved: { version: 3, priorValue: file1.file.fileId } }));

  const svgRead = await f.opRaw("collectionAttachmentRead", {
    datasetId: ATT_DS,
    tableId: ATT_TBL,
    recordId: "exp-1",
    fieldId: ATT_FILE,
    fileId: svgFileId,
  });
  expect(svgRead.status).toBe(200);
  expect(svgRead.headers.get("content-type")).toBe("application/octet-stream");
  expect(svgRead.headers.get("x-content-type-options")).toBe("nosniff");
  expect(svgRead.headers.get("cache-control")).toBe("private, no-store");
  expect(new Uint8Array(await svgRead.arrayBuffer())).toEqual(svgBytes);

  expect(
    (
      await f.opRaw("collectionAttachmentRead", {
        datasetId: ATT_DS,
        tableId: ATT_TBL,
        recordId: "exp-1",
        fieldId: ATT_FILE,
        fileId: file1.file.fileId,
      })
    ).status,
  ).toBe(404);
});

it("stops a phone's upload when its access or its sign-in ends mid-body, and keeps no blob", async () => {
  const f = await attachments();
  const parts = () => [0, 1, 2].map(() => new Uint8Array(512 * 1024));
  const meta = (n: number) =>
    attachmentMeta({
      idempotencyKey: id(n),
      name: "scan.bin",
      contentType: "application/octet-stream",
      byteLength: 3 * 512 * 1024,
    });
  const hidden = await f.upload(
    meta(222),
    arriving(parts(), (n) => n === 1 && f.showOnPhone(false)),
  );
  expect(hidden).toEqual(notFound);
  f.showOnPhone(true);
  const signedOut = await f.upload(
    meta(223),
    arriving(parts(), (n) => n === 1 && revoked.add("phone-1")),
  );
  expect(signedOut.status).toBe(401);
  expect(await f.blobs()).toBe(0);
});

it.each([
  {
    failure: "the first failed open",
    error: Object.assign(new PersistentRuntimeError("replay_not_saved", "No room. Try again."), {
      storageFull: "No room.",
      retryAfterMs: 5_000,
    }),
    code: DATASET_STORAGE_FULL,
  },
  {
    failure: "the wait after it",
    error: new DatasetReopenWaitError(5_000, "No room."),
    code: DATASET_STORAGE_FULL,
  },
  { failure: "another wait", error: new DatasetReopenWaitError(5_000), code: "server_busy" },
])("tells the phone whether storage is full, for $failure", async ({ error, code }) => {
  const f = await phone(["r00"]);
  f.during(() => {
    throw error;
  });
  const answer = await f.opRaw("collectionRecords", { datasetId: DATASET, tableId: PEOPLE });
  expect([answer.status, answer.headers.get("retry-after")]).toEqual([503, "5"]);
  expect(await answer.json()).toMatchObject({ ok: false, code });
});
