import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { DatasetDefinition, DatasetRevision } from "@dohc/security-contract/dataset";
import { createDatasetHandler } from "../ipc/datasetIpc";
import { openedLocalState } from "../testing/preparedLocalState";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import { createDatasetFixtureCompiler } from "../testing/datasetFixtureCompiler";
import { unguardedCollections } from "../testing/collectionsHolder";
import {
  createLocalDatasetHost,
  type LocalDatasetHost,
  type LocalDatasetHostOptions,
} from "./localDatasetHost";
import { generateDatasetSources } from "./datasetGenerator";
import { generateFieldMigration } from "./datasetFieldMigration";
import { STORE_PATH } from "./localDatasetFolders";
import type { IntakeFieldValue, IntakeRecord } from "./localIntakes";

const compile = createDatasetFixtureCompiler();
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const text = (n: number, name: string, required = false) => ({
  fieldId: id(n),
  name,
  sqlColumn: name.toLowerCase(),
  type: "text" as const,
  required,
  unique: false,
});
const definition: DatasetDefinition = {
  formatVersion: 1,
  datasetId: id(1),
  name: "Requests",
  schemaPath: "data/schema.sql",
  operationsPath: "data/operations.js",
  tables: [
    {
      tableId: id(2),
      name: "Requests",
      sqlName: "requests",
      primaryKey: "id",
      fields: [
        { ...text(3, "ID", true), unique: true },
        text(4, "Name", true),
        text(5, "Note"),
        text(6, "Private"),
      ],
    },
  ],
  operations: [
    {
      operationId: id(7),
      name: "submit",
      label: "Submit",
      tableId: id(2),
      kind: "create",
      access: "link",
      readOnly: false,
      fieldIds: [id(4), id(5), id(6)],
    },
    {
      operationId: id(8),
      name: "list",
      label: "List",
      tableId: id(2),
      kind: "read",
      access: "owner",
      readOnly: true,
      fieldIds: [id(3), id(4), id(5), id(6)],
    },
  ],
};

const roots: string[] = [],
  hosts: LocalDatasetHost[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function open(workspaceRoot: string, extra: Partial<LocalDatasetHostOptions> = {}) {
  await openedLocalState({ workspaceId: "w", rootPath: workspaceRoot });
  const host = await createLocalDatasetHost({
    workspaceId: "w",
    workspaceRoot,
    holder: unguardedCollections,
    localPersonId: () => "person-local",
    compile,
    ...extra,
  });
  hosts.push(host);
  return host;
}
async function fixture(extra: Partial<LocalDatasetHostOptions> = {}) {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "dohc-intakes-"));
  roots.push(workspaceRoot);
  const host = await open(workspaceRoot, extra);
  const adapter = sourceCaptureAdapter(
    new Map(Object.entries(generateDatasetSources(definition).files)),
  );
  const prepared = await host.prepare({ descriptorPath: "data/dataset.json", adapter });
  const revision: DatasetRevision = await host.approve({
    preparationId: prepared.preparationId,
    revisionSha256: prepared.revision.revisionSha256,
  });
  const record = (over: Partial<IntakeRecord> = {}): IntakeRecord => ({
    deploymentId: id(50),
    appRoot: "app",
    // A self-hosted server on this computer.
    serverUrl: "http://127.0.0.1:8787",
    relayUrl: "http://localhost:8787/relay",
    userId: "user-1",
    digest: "a".repeat(64),
    listName: "Requests",
    fields: [
      { fieldId: id(4), name: "Name", required: true },
      { fieldId: id(5), name: "Note", required: false },
    ],
    action: "Create record",
    files: ["app/index.html", "app/app.publish.json"],
    local: {
      kind: "dataset",
      datasetId: id(1),
      revision: revision.revision,
      revisionSha256: revision.revisionSha256,
      operationIds: [id(7)],
      createFields: [{ operationId: id(7), fieldIds: [id(4), id(5)] }],
    },
    remote: { revision: 1, revisionSha256: "b".repeat(64), readId: id(60), deleteId: id(61) },
    phase: "starting",
    ...over,
  });
  const rows = async (on = host) => {
    const current = on.approvedArtifacts(id(1)).revision;
    return (
      (
        await on.query({
          datasetId: id(1),
          revision: current.revision,
          revisionSha256: current.revisionSha256,
          operationId: id(8),
          idempotencyKey: "read",
          input: {},
        })
      ).result as { rows: Array<{ values: Record<string, IntakeFieldValue> }> }
    ).rows.map((row) => row.values);
  };
  return { host, workspaceRoot, record, rows, adapter, revision };
}
const deliver = (
  host: LocalDatasetHost,
  rowId: string,
  values: Record<string, IntakeFieldValue>,
  assertCurrent = () => {},
) =>
  host.intakes.deliver({
    deploymentId: id(50),
    rowId,
    values,
    signal: new AbortController().signal,
    assertCurrent,
  });

it("adds each accepted response once as the link, even after a restart", async () => {
  const f = await fixture();
  f.host.intakes.save(f.record());
  f.host.intakes.save(f.record({ registered: true, phase: "live" }));
  expect(f.host.intakes.list()).toEqual([f.record({ registered: true, phase: "live" })]);
  const changed: string[] = [];
  const reopened = async () => {
    await f.host.close();
    hosts.splice(hosts.indexOf(f.host), 1);
    return open(f.workspaceRoot, { onRecordsCommitted: (datasetId) => changed.push(datasetId) });
  };
  await deliver(f.host, "row-1", { [id(4)]: "Ana", [id(5)]: null });
  await deliver(f.host, "row-1", { [id(4)]: "Ana", [id(5)]: null });
  const host = await reopened();
  await deliver(host, "row-1", { [id(4)]: "Ana", [id(5)]: null });
  await deliver(host, "row-2", { [id(4)]: "Ben", [id(5)]: "Late" });
  expect(changed).toEqual([id(1)]);
  expect(await f.rows(host)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ [id(4)]: "Ana", [id(5)]: null, [id(6)]: null }),
      expect.objectContaining({ [id(4)]: "Ben", [id(5)]: "Late" }),
    ]),
  );
  expect((await f.rows(host)).length).toBe(2);
  // The visitor's link reaches only its create, never as the owner.
  const permissions = await host.permissions({ datasetId: id(1) });
  expect(permissions.permissions.map(({ kind, principal }) => [kind, principal])).toEqual([
    ["app", `intake:${id(50)}`],
  ]);
});

it("refuses fields the link does not collect and checks the account inside the commit", async () => {
  const f = await fixture();
  f.host.intakes.save(f.record({ phase: "live" }));
  await expect(deliver(f.host, "row-1", { [id(4)]: "Ana", [id(6)]: "x" })).rejects.toThrow(
    "fields the link does not collect",
  );
  await expect(deliver(f.host, "row-1", { [id(5)]: "No name" })).rejects.toThrow("no Name");
  await deliver(f.host, "row-2", { [id(4)]: "Kept" });
  // Another connection can't take the store's write lock while the commit holds it.
  const probe = new DatabaseSync(join(f.workspaceRoot, STORE_PATH));
  let inCommit = 0;
  try {
    await expect(
      deliver(f.host, "row-3", { [id(4)]: "Switched" }, () => {
        try {
          probe.exec("BEGIN IMMEDIATE; ROLLBACK");
        } catch {
          inCommit++;
          throw new Error("Another account is signed in.");
        }
      }),
    ).rejects.toThrow("Another account");
  } finally {
    probe.close();
  }
  expect(inCommit).toBe(1);
  expect((await f.rows()).map((row) => row[id(4)])).toEqual(["Kept"]);
});

it("keeps a link's server, account and list, and removes only an ended link", async () => {
  const f = await fixture();
  f.host.intakes.save(f.record({ registered: true, phase: "live" }));
  for (const changed of [
    f.record({ registered: true, phase: "live", serverUrl: "https://other.example" }),
    f.record({ registered: true, phase: "starting" }),
    f.record({ phase: "live" }),
  ])
    expect(() => f.host.intakes.save(changed)).toThrow("keeps its server");
  const wider = f.record({ deploymentId: id(51) });
  wider.local = { ...wider.local, operationIds: [id(7), id(8)] };
  expect(() => f.host.intakes.save(wider)).toThrow("invalid");
  for (const serverUrl of [
    "https://t@drive.example",
    "https://drive.example/?token=t",
    "file:///srv",
  ])
    expect(() => f.host.intakes.save(f.record({ deploymentId: id(52), serverUrl }))).toThrow(
      "invalid",
    );
  // Only the operation id the owner approved is trusted. The action is the words they saw.
  const other = f.record({ deploymentId: id(53), action: "Read records" });
  other.local = { ...other.local, operationIds: [id(8)] };
  expect(() => f.host.intakes.save(other)).toThrow(/invalid/i);
  expect(() => f.host.intakes.remove(id(50))).toThrow("End this link");
  f.host.intakes.save(f.record({ registered: true, phase: "draining" }));
  await deliver(f.host, "row-1", { [id(4)]: "Drained" });
  f.host.intakes.remove(id(50));
  expect(f.host.intakes.list()).toEqual([]);
  expect((await f.host.permissions({ datasetId: id(1) })).permissions).toEqual([]);
  await expect(deliver(f.host, "row-2", { [id(4)]: "Late" })).rejects.toThrow("no longer saved");
  expect((await f.rows()).map((row) => row[id(4)])).toEqual(["Drained"]);
});

it("delivers nothing once the home's lists are on a server, but still ends the link", async () => {
  let server: ReturnType<NonNullable<LocalDatasetHostOptions["collectionsServer"]>> = null;
  const f = await fixture({ collectionsServer: () => server });
  f.host.intakes.save(f.record({ phase: "live" }));
  server = {} as NonNullable<typeof server>;
  await expect(deliver(f.host, "row-1", { [id(4)]: "Ana" })).rejects.toThrow("on a server");
  expect(() =>
    f.host.intakes.save(f.record({ phase: "live", publicationId: "publication-1" })),
  ).toThrow("on a server");
  f.host.intakes.save(f.record({ phase: "draining" }));
  expect(f.host.intakes.list()).toEqual([f.record({ phase: "draining" })]);
  server = null;
  expect(await f.rows()).toEqual([]);
});

it("ends a link after its list is archived", async () => {
  const f = await fixture();
  f.host.intakes.save(f.record({ registered: true, phase: "live" }));
  await f.host.archive({ datasetId: id(1) });
  // A new link can't reach an archived list.
  expect(() => f.host.intakes.save(f.record({ deploymentId: id(54) }))).toThrow("archived");
  const ended = f.record({
    registered: true,
    phase: "draining",
    grant: { shareId: "s", grantId: "g" },
  });
  f.host.intakes.save(ended);
  expect(f.host.intakes.list()).toEqual([ended]);
  const preview = f.host.deletePreview({ datasetId: id(1) });
  await expect(
    f.host.deleteDataset({
      datasetId: id(1),
      expected: preview.cursor,
      reviewToken: preview.reviewToken,
      acknowledge: true,
    }),
  ).rejects.toThrow(/Wait for submissions.*restore it first/);
  await f.host.restore({ datasetId: id(1) });
  await deliver(f.host, "row-1", { [id(4)]: "Kept" });
  f.host.intakes.remove(id(50));
  expect(f.host.intakes.list()).toEqual([]);
});

it("refuses a breaking required field before writing any revision files, while allowing optional fields", async () => {
  const { host, adapter, revision, record } = await fixture();
  host.intakes.save(record({ registered: true, phase: "live" }));
  const dataset = createDatasetHandler({
    flushSourceCapture: async () => ({ heldFiles: [], deferredWrites: [] }),
    withWorkspaceOperation: async (_caller, _id, work) =>
      work({
        workspace: { workspaceId: "w" },
        signal: new AbortController().signal,
        scope: "window:1",
        assertCurrent() {},
      }),
    hostForWorkspace: async () => host,
    collectionPlace: async () => ({ kind: "here" }),
    withAdapter: async (_workspace, work) => work(adapter),
    createSources: async () => {
      throw new Error("Attempted to write revision files");
    },
  });
  await expect(
    dataset("owner", {
      action: "prepareSchemaChange",
      workspaceId: "w",
      datasetPath: "data/dataset.json",
      revision: revision.revision,
      revisionSha256: revision.revisionSha256,
      change: {
        kind: "removeField",
        tableId: id(2),
        fieldId: id(5),
      },
    }),
  ).rejects.toMatchObject({
    name: "FieldChangeRefusalError",
    message: expect.stringMatching(/Cannot remove Note while app collects it.*Published apps/),
  });
  // An optional field is non-breaking, so prepareSchemaChange proceeds past the refusal check to writeSources.
  await expect(
    dataset("owner", {
      action: "prepareSchemaChange",
      workspaceId: "w",
      datasetPath: "data/dataset.json",
      revision: revision.revision,
      revisionSha256: revision.revisionSha256,
      change: {
        kind: "addField",
        tableId: id(2),
        field: { name: "Status", type: "text", required: false, unique: false },
      },
    }),
  ).rejects.toThrow("Attempted to write revision files");
});

it("judges a published form by its own rule, so safe changes need no review", async () => {
  const { host, revision, record } = await fixture();
  host.intakes.save(record({ registered: true, phase: "live" }));
  const files = new Map(Object.entries(generateDatasetSources(definition).files));
  const dataset = createDatasetHandler({
    flushSourceCapture: async () => ({ heldFiles: [], deferredWrites: [] }),
    withWorkspaceOperation: async (_caller, _id, work) =>
      work({
        workspace: { workspaceId: "w" },
        signal: new AbortController().signal,
        scope: "window:1",
        assertCurrent() {},
      }),
    hostForWorkspace: async () => host,
    collectionPlace: async () => ({ kind: "here" }),
    withAdapter: async (_workspace, work) => work(sourceCaptureAdapter(files)),
    createSources: async (_workspace, sources) => {
      for (const [path, source] of Object.entries(sources)) files.set(path, source);
    },
  });
  const prepare = async (change: Record<string, unknown>) => {
    const result = await dataset("owner", {
      action: "prepareSchemaChange",
      workspaceId: "w",
      datasetPath: "data/dataset.json",
      revision: revision.revision,
      revisionSha256: revision.revisionSha256,
      change: { tableId: id(2), ...change },
    });
    if (result.kind !== "migration-prepared") throw new Error("Expected a review");
    await dataset("owner", {
      action: "discard",
      workspaceId: "w",
      preparationId: result.preparationId,
    });
    return result;
  };
  const form = (status: "compatible" | "incompatible", reasons?: string[]) => [
    {
      scope: "form",
      publicationId: `intake:${id(50)}`,
      appRoot: "app",
      pinnedRevision: revision.revision,
      pinnedRevisionSha256: revision.revisionSha256,
      operationIds: [id(7)],
      status,
      ...(reasons ? { reasons } : {}),
    },
  ];
  // Every change the form's own rule calls safe lists the form as working, with nothing left unchecked.
  for (const change of [
    { kind: "addField", field: { name: "Status", type: "text", required: false, unique: false } },
    {
      kind: "addField",
      field: { name: "Stage", type: "text", required: true, unique: false, default: "New" },
    },
    { kind: "renameField", fieldId: id(5), name: "Details" },
    { kind: "removeField", fieldId: id(6) },
  ]) {
    const prepared = await prepare(change);
    expect(prepared.boundAppsIncomplete, change.kind).toBeUndefined();
    expect(prepared.boundApps, change.kind).toEqual(form("compatible"));
  }
  // A change that would stop the form, written by hand as an agent would, names the form with its own reason.
  const next = structuredClone(definition);
  Object.assign(next.tables[0]!.fields[2]!, { type: "number" });
  for (const [path, source] of Object.entries(generateDatasetSources(next).files))
    files.set(path, source);
  files.set(
    "data/migration.sql",
    generateFieldMigration({
      previous: definition,
      next,
      schemaSql: host.approvedArtifacts(id(1)).schemaSql,
      tableId: id(2),
      field: text(5, "Note"),
      numberMarks: { group: ",", decimal: "." },
    }).migrationSql,
  );
  const breaking = await dataset("owner", {
    action: "prepareMigration",
    workspaceId: "w",
    datasetPath: "data/dataset.json",
    migrationPath: "data/migration.sql",
  });
  if (breaking.kind !== "migration-prepared") throw new Error("Expected a review");
  expect(breaking.boundAppsIncomplete).toBeUndefined();
  expect(breaking.boundApps).toEqual(
    form("incompatible", [
      expect.stringMatching(/Cannot change Note's type while app collects it/),
    ]),
  );
  await dataset("owner", {
    action: "discard",
    workspaceId: "w",
    preparationId: breaking.preparationId,
  });
  for (const [path, source] of Object.entries(generateDatasetSources(definition).files))
    files.set(path, source);
  // The access panel and `dohc dataset permissions` list the form, checked.
  const permissions = await dataset("owner", {
    action: "permissions",
    workspaceId: "w",
    datasetPath: "data/dataset.json",
  });
  expect(permissions).toMatchObject({ boundApps: form("compatible") });
  expect(permissions).not.toHaveProperty("boundAppsIncomplete");
});

it.each(["rename", "add", "type"])(
  "keeps pending submissions deliverable through a list change (%s)",
  async (change) => {
    const f = await fixture();
    f.host.intakes.save(f.record({ registered: true, phase: "live" }));
    await deliver(f.host, "first", { [id(4)]: "Ana" });
    const previous = f.host.approvedArtifacts(id(1));
    const next = structuredClone(previous.revision.definition);
    if (change === "add") {
      next.tables[0]!.fields.push(text(9, "Status"));
      next.operations[1]!.fieldIds.push(id(9));
    } else if (change === "type") Object.assign(next.tables[0]!.fields[2]!, { type: "number" });
    else next.tables[0]!.fields[2]!.name = "Details";
    const files = new Map(Object.entries(generateDatasetSources(next).files));
    const { migrationSql } = generateFieldMigration({
      previous: previous.revision.definition,
      next,
      schemaSql: previous.schemaSql,
      tableId: id(2),
      field: text(5, "Note"),
      numberMarks: { group: ",", decimal: "." },
    });
    files.set("data/migration.sql", migrationSql);
    const apply = async () => {
      const review = await f.host.prepareMigration({
        datasetId: id(1),
        descriptorPath: "data/dataset.json",
        migrationPath: "data/migration.sql",
        adapter: sourceCaptureAdapter(files),
      });
      return f.host.approveMigration({
        preparationId: review.preparationId,
        revisionSha256: review.revision.revisionSha256,
        approvalDigest: review.approvalDigest,
      });
    };
    const nonBreaking = change === "rename" || change === "add";
    if (nonBreaking) {
      await apply();
      // Atomic migration advanced the intake's local binding to revision 2.
      expect(f.host.intakes.list()[0]!.local.revision).toBe(2);
    } else {
      await expect(apply()).rejects.toThrow(/Published apps/);
    }
    f.host.intakes.save(f.record({ registered: true, phase: "draining" }));
    if (!nonBreaking) await expect(apply()).rejects.toThrow(/Wait for submissions/);
    await deliver(f.host, "first", { [id(4)]: "Ana" });
    await deliver(f.host, "second", { [id(4)]: "Ben" });
    expect(await f.rows()).toHaveLength(2);
    f.host.intakes.remove(id(50));
    if (!nonBreaking) await apply();
  },
);

it("delivers typed fields and preserves explicit null for optional fields with defaults", async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "dohc-intakes-typed-"));
  roots.push(workspaceRoot);
  const host = await open(workspaceRoot);
  const [QTY, AGREE, SIZE, TAGS] = [10, 11, 12, 13].map(id) as [string, string, string, string];
  const typedDef: DatasetDefinition = {
    formatVersion: 1,
    datasetId: id(1),
    name: "Orders",
    schemaPath: "data/schema.sql",
    operationsPath: "data/operations.js",
    tables: [
      {
        tableId: id(2),
        name: "Orders",
        sqlName: "orders",
        primaryKey: "id",
        fields: [
          { ...text(3, "ID", true), unique: true },
          text(4, "Name", true),
          {
            fieldId: QTY,
            name: "Qty",
            sqlColumn: "qty",
            type: "number",
            required: false,
            unique: false,
            default: 5,
          },
          {
            fieldId: AGREE,
            name: "OptIn",
            sqlColumn: "opt_in",
            type: "checkbox",
            required: false,
            unique: false,
            default: true,
          },
          {
            fieldId: SIZE,
            name: "Size",
            sqlColumn: "size",
            type: "select",
            required: false,
            unique: false,
            options: ["S", "M", "L"],
            default: "M",
          },
          {
            fieldId: TAGS,
            name: "Tags",
            sqlColumn: "tags",
            type: "multi-select",
            required: false,
            unique: false,
            options: ["Rush", "Gift"],
          },
        ],
      },
    ],
    operations: [
      {
        operationId: id(7),
        name: "submit",
        label: "Submit",
        tableId: id(2),
        kind: "create",
        access: "link",
        readOnly: false,
        fieldIds: [id(4), QTY, AGREE, SIZE, TAGS],
      },
      {
        operationId: id(8),
        name: "list",
        label: "List",
        tableId: id(2),
        kind: "read",
        access: "owner",
        readOnly: true,
        fieldIds: [id(3), id(4), QTY, AGREE, SIZE, TAGS],
      },
    ],
  };
  const adapter = sourceCaptureAdapter(
    new Map(Object.entries(generateDatasetSources(typedDef).files)),
  );
  const prepared = await host.prepare({ descriptorPath: "data/dataset.json", adapter });
  const revision = await host.approve({
    preparationId: prepared.preparationId,
    revisionSha256: prepared.revision.revisionSha256,
  });
  host.intakes.save({
    deploymentId: id(50),
    appRoot: "app",
    serverUrl: "http://127.0.0.1:8787",
    relayUrl: "http://localhost:8787/relay",
    userId: "user-1",
    digest: "a".repeat(64),
    listName: "Orders",
    fields: [
      { fieldId: id(4), name: "Name", required: true, type: "text" },
      { fieldId: QTY, name: "Qty", required: false, type: "number", hasDefault: true },
      { fieldId: AGREE, name: "OptIn", required: false, type: "checkbox", hasDefault: true },
      {
        fieldId: SIZE,
        name: "Size",
        required: false,
        type: "select",
        options: ["S", "M", "L"],
        hasDefault: true,
      },
      {
        fieldId: TAGS,
        name: "Tags",
        required: false,
        type: "multi-select",
        options: ["Rush", "Gift"],
      },
    ],
    action: "Submit",
    files: ["app/index.html"],
    local: {
      kind: "dataset",
      datasetId: id(1),
      revision: revision.revision,
      revisionSha256: revision.revisionSha256,
      operationIds: [id(7)],
      createFields: [{ operationId: id(7), fieldIds: [id(4), QTY, AGREE, SIZE, TAGS] }],
    },
    remote: { revision: 1, revisionSha256: "b".repeat(64), readId: id(60), deleteId: id(61) },
    registered: true,
    phase: "live",
  });
  await host.intakes.deliver({
    deploymentId: id(50),
    rowId: "row-explicit-null",
    values: { [id(4)]: "Ada", [QTY]: null, [AGREE]: false, [SIZE]: null, [TAGS]: ["Rush", "Gift"] },
    signal: new AbortController().signal,
    assertCurrent() {},
  });
  const queried = (
    await host.query({
      datasetId: id(1),
      revision: revision.revision,
      revisionSha256: revision.revisionSha256,
      operationId: id(8),
      idempotencyKey: "read-typed",
      input: {},
    })
  ).result as { rows: Array<{ values: Record<string, IntakeFieldValue> }> };
  expect(queried.rows[0]!.values).toEqual(
    expect.objectContaining({
      [id(4)]: "Ada",
      [QTY]: null,
      [AGREE]: false,
      [SIZE]: null,
      [TAGS]: ["Rush", "Gift"],
    }),
  );
});

it("replays receipts across default-changing migrations and accounts binding bytes across digit boundaries", async () => {
  const f = await fixture();
  f.host.intakes.save(f.record({ registered: true, phase: "live" }));
  // 1. Deliver a row with null for optional Note (no default at rev 1 -> Note omitted in body).
  await deliver(f.host, "row-before-default", { [id(4)]: "Ada", [id(5)]: null });
  expect(await f.rows()).toHaveLength(1);

  const migrateTo = async (mutate: (def: DatasetDefinition) => void) => {
    const previous = f.host.approvedArtifacts(id(1));
    const next = structuredClone(previous.revision.definition);
    mutate(next);
    const files = new Map(Object.entries(generateDatasetSources(next).files));
    const { migrationSql } = generateFieldMigration({
      previous: previous.revision.definition,
      next,
      schemaSql: previous.schemaSql,
      tableId: id(2),
      field: text(5, "Note"),
      numberMarks: { group: ",", decimal: "." },
    });
    files.set("data/migration.sql", migrationSql);
    const review = await f.host.prepareMigration({
      datasetId: id(1),
      descriptorPath: "data/dataset.json",
      migrationPath: "data/migration.sql",
      adapter: sourceCaptureAdapter(files),
    });
    await f.host.approveMigration({
      preparationId: review.preparationId,
      revisionSha256: review.revision.revisionSha256,
      approvalDigest: review.approvalDigest,
    });
  };

  // 2. Migrate rev 1 -> rev 2 adding a default on Note (hasDefault changes false -> true!).
  await migrateTo((def) => {
    Object.assign(def.tables[0]!.fields[2]!, { default: "fallback" });
  });
  expect(f.host.intakes.list()[0]!.local.revision).toBe(2);

  // Replaying the EXACT same rowId (simulating lost relay ack across the default-adding migration)
  // must match the rev-1 receipt idempotently without duplicating or wedging!
  await deliver(f.host, "row-before-default", { [id(4)]: "Ada", [id(5)]: null });
  expect(await f.rows()).toHaveLength(1);

  // 3. Advance through revision 10 (crossing the 9 -> 10 digit boundary where binding_json grows by 1 byte),
  // then drain and remove the intake — binding byte accounting must stay exact without underflow!
  for (let rev = 3; rev <= 10; rev++) {
    await migrateTo((def) => {
      def.tables[0]!.fields[1]!.name = `Name ${rev}`;
    });
  }
  expect(f.host.intakes.list()[0]!.local.revision).toBe(10);
  f.host.intakes.save(f.record({ registered: true, phase: "draining" }));
  f.host.intakes.remove(id(50));
  expect(f.host.intakes.list()).toEqual([]);
});
