import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { openedLocalState } from "../testing/preparedLocalState";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import { type DatasetDefinition, type DatasetRevision } from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import { DatasetResult, DesktopDatasetResult, type DatasetSchemaChange } from "@dohc/cli/dataset";
import { DatasetSchemaChangeError, generateDatasetSchemaChange } from "./datasetSchemaChanges";
import { invalidateDatasetAddresses, resolveDatasetAddress } from "./datasetAddress";
import { generateDatasetSources } from "./datasetGenerator";
import { createLocalDatasetHost, type LocalDatasetHost } from "./localDatasetHost";
import { createDatasetHandler } from "../ipc/datasetIpc";
import { noSavedFieldUses, onlyNullColumnChange } from "./unusedField";
import { ipcWireError, readError } from "../ipc/errorWords";

import { createDatasetFixtureCompiler } from "../testing/datasetFixtureCompiler";
import { unguardedCollections } from "../testing/collectionsHolder";

const compileFixture = createDatasetFixtureCompiler();

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const definition: DatasetDefinition = {
  formatVersion: 1,
  datasetId: id(1),
  name: "People",
  schemaPath: "people/schema.sql",
  operationsPath: "people/operations.js",
  tables: [
    {
      tableId: id(2),
      name: "People",
      sqlName: "people",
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
      label: "List",
      tableId: id(2),
      kind: "read",
      access: "owner",
      readOnly: true,
      fieldIds: [id(3), id(4)],
    },
    {
      operationId: id(6),
      name: "add",
      label: "Add",
      tableId: id(2),
      kind: "create",
      access: "owner",
      readOnly: false,
      fieldIds: [id(4)],
    },
    {
      operationId: id(7),
      name: "edit",
      label: "Edit",
      tableId: id(2),
      kind: "edit",
      access: "owner",
      readOnly: false,
      fieldIds: [id(4)],
    },
    {
      operationId: id(8),
      name: "submit",
      label: "Submit",
      tableId: id(2),
      kind: "create",
      access: "link",
      readOnly: false,
      fieldIds: [id(4)],
    },
  ],
};
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});
async function fixture(
  initial: DatasetDefinition = definition,
  remote = false,
  numberMarks = { group: ",", decimal: "." },
  maxStoredBytes?: number,
) {
  const root = await mkdtemp(join(tmpdir(), "dohc-schema-evolution-"));
  // Workers and exports live in .dohc/local, which an engine open prepares.
  await openedLocalState({ workspaceId: "w", rootPath: root });
  const host = await createLocalDatasetHost({
    holder: unguardedCollections,
    localPersonId: () => "person-local",
    workspaceId: "w",
    workspaceRoot: root,
    capacityBytes: 1024 * 1024,
    compile: compileFixture,
    ...(maxStoredBytes ? { maxStoredBytes } : {}),
  });
  cleanup.push(async () => {
    await host.close();
    await rm(root, { recursive: true, force: true });
  });
  const files = new Map(Object.entries(generateDatasetSources(initial).files));
  const adapter = sourceCaptureAdapter(files);
  const main = {
    id: "main",
    workspaceId: "w",
    kind: "main",
    name: "Main",
    createdAtMs: 1,
  } as const;
  adapter.getActiveVersion = async () => main;
  adapter.listVersions = async () => [main];
  const first = await host.prepare({ descriptorPath: "people/dataset.json", adapter });
  const revision = await host.approve({
    preparationId: first.preparationId,
    revisionSha256: first.revision.revisionSha256,
  });
  const workspace = { workspaceId: "w", rootPath: root };
  const signal = new AbortController().signal,
    scope = "window:1";
  let credentialGeneration = 1;
  let alterSources: ((paths: string[]) => void) | undefined;
  const local = remote
    ? ({
        approvedArtifacts() {
          throw new Error("Local store is fenced");
        },
        prepareMigrationCandidate() {
          throw new Error("Local store is fenced");
        },
        approveMigrationCandidate() {
          throw new Error("Local store is fenced");
        },
      } as unknown as LocalDatasetHost)
    : host;
  const policy = { local: !remote, drafts: false };
  const handler = createDatasetHandler({
    numberMarks: () => numberMarks,
    privateHome: () => policy.local,
    hasDrafts: async () => policy.drafts,
    collectionPlace: async () =>
      remote ? { kind: "server", host: "example.com" } : { kind: "here" },
    withMainVersionLock: async (_workspace, work) => work(),
    flushSourceCapture: async () => ({ heldFiles: [], deferredWrites: [] }),
    withWorkspaceOperation: async (_caller, _id, work) => {
      let active = true;
      try {
        return await work({
          workspace,
          signal,
          scope,
          assertCurrent() {
            if (!active) throw new Error("This workspace authority lease was released.");
          },
        });
      } finally {
        active = false;
      }
    },
    currentCredentialGeneration: () => credentialGeneration,
    hostForWorkspace: async () => local,
    ...(remote
      ? {
          dataForWorkspace: async () =>
            ({
              approvedArtifacts: async (datasetId: string) => host.approvedArtifacts(datasetId),
              prepareMigrationCandidate: host.prepareMigrationCandidate,
              approveMigrationCandidate: host.approveMigrationCandidate,
              discardMigrationCandidate: host.discardMigrationCandidate,
              migrationPreviewPage: host.migrationPreviewPage,
            }) as unknown as import("./remoteDataset").OwnerDatasetData,
        }
      : {}),
    withAdapter: async (_workspace, work) => work(adapter),
    createSources: async (_workspace, sources) => {
      for (const [path, source] of Object.entries(sources)) {
        if (files.has(path)) throw new Error("Existing source");
        files.set(path, source);
      }
      invalidateDatasetAddresses({ workspaceId: "w" });
      alterSources?.(Object.keys(sources));
    },
  });
  async function prepare(
    change: DatasetSchemaChange,
    current = host.approvedArtifacts(id(1)).revision,
    checkUnused = false,
  ) {
    const result = await handler("owner", {
      action: "prepareSchemaChange",
      ...(checkUnused ? { checkUnused: true } : {}),
      workspaceId: "w",
      datasetPath: "people/dataset.json",
      revision: current.revision,
      revisionSha256: current.revisionSha256,
      change,
    });
    if (result.kind !== "migration-prepared") throw new Error("Expected a review");
    return result;
  }
  return {
    host,
    files,
    adapter,
    revision,
    prepare,
    handler,
    root,
    policy,
    tamper(fn: (paths: string[]) => void) {
      alterSources = fn;
    },
    changeCredentials() {
      credentialGeneration++;
    },
  };
}
const call = (revision: DatasetRevision, operationId: string, input = {}, key = "read") => ({
  datasetId: id(1),
  revision: revision.revision,
  revisionSha256: revision.revisionSha256,
  operationId,
  input,
  idempotencyKey: key,
});
const approve = async (
  setup: Awaited<ReturnType<typeof fixture>>,
  review: Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>["prepare"]>>,
  guarded = false,
) => {
  const result = await setup.handler("owner", {
    action: "approveMigration",
    ...(guarded ? { onlyIfUnused: true } : {}),
    workspaceId: "w",
    preparationId: review.preparationId,
    revisionSha256: review.revision.revisionSha256,
    approvalDigest: review.approvalDigest,
  });
  if (result.kind !== "migrated") throw new Error("Expected migration");
  return result;
};

it("recovers a removed field without rolling back later records", async () => {
  const list = structuredClone(definition);
  list.operations.push({
    operationId: id(9),
    name: "remove",
    label: "Delete",
    tableId: id(2),
    kind: "delete",
    access: "owner",
    readOnly: false,
    fieldIds: [],
  });
  const f = await fixture(list);
  const added = await approve(
    f,
    await f.prepare({
      kind: "addField",
      tableId: id(2),
      field: { name: "Delivery", type: "text", required: false, unique: false },
    }),
  );
  const field = added.revision.definition.tables[0]!.fields.at(-1)!.fieldId;
  const create = async (revision: DatasetRevision, name: string, value?: string) => {
    const result = await f.host.action(
      call(
        revision,
        id(6),
        {
          values: { [id(4)]: name, ...(value === undefined ? {} : { [field]: value }) },
        },
        name,
      ),
    );
    return (result.result as { id: string }).id;
  };
  const coffee = await create(added.revision, "Coffee", "Private delivery note");
  const deleted = await create(added.revision, "Juice", "Deleted note");
  const removed = await approve(
    f,
    await f.prepare({ kind: "removeField", tableId: id(2), fieldId: field }),
  );
  const revision = removed.revision;
  await f.host.action(
    call(
      revision,
      id(7),
      {
        id: coffee,
        expectedVersion: 1,
        values: { [id(4)]: "Coffee paid" },
      },
      "update",
    ),
  );
  const tea = await create(revision, "Tea");
  await f.host.action(call(revision, id(9), { id: deleted, expectedVersion: 1 }, "delete"));
  const files = new Map(f.files);
  const request = {
    action: "prepareHistoryRestore",
    datasetPath: "people/dataset.json",
    expectedDatasetId: id(1),
    workspaceId: "w",
    revision: revision.revision,
    revisionSha256: revision.revisionSha256,
    changedRevisionSha256: revision.revisionSha256,
    targetRevisionSha256: added.revision.revisionSha256,
  } as const;
  // Chat-card Undo must never prepare a change that brings back private values.
  await expect(f.handler("owner", request)).rejects.toThrow(/altered fields/);
  const prepare = async () => {
    const review = await f.handler("owner", { ...request, reviewRemovedField: true });
    if (review.kind !== "migration-prepared") throw Error("Expected a review");
    return review;
  };
  const first = await prepare();
  expect(first.candidate.restoredField).toBe(field);
  await expect(approve(f, first, true)).rejects.toThrow(/review/i);
  await expect(
    f.host.approveMigrationCandidate({
      workspaceId: "w",
      datasetId: id(1),
      candidateId: first.candidate.candidateId,
      checkpointSha256: first.candidate.checkpointSha256,
    }),
  ).rejects.toThrow();
  f.policy.drafts = true;
  await expect(approve(f, first)).rejects.toThrow(/review/i);
  f.policy.drafts = false;
  const discard = await prepare();
  await f.handler("owner", {
    action: "discardMigration",
    workspaceId: "w",
    preparationId: discard.preparationId,
  });
  await expect(approve(f, discard)).rejects.toThrow(/expired/i);
  const stale = await prepare();
  await f.host.action(
    call(
      revision,
      id(7),
      {
        id: coffee,
        expectedVersion: 2,
        values: { [id(4)]: "Coffee paid again" },
      },
      "second-update",
    ),
  );
  await expect(approve(f, stale)).rejects.toThrow(/review/i);
  const review = await prepare();
  expect(review.candidate.restore).toBeUndefined();
  expect(review.migrationSql).not.toContain("Private delivery note");
  expect(f.files).toEqual(files);
  const restored = await approve(f, review);
  const { rows } = (await f.host.query(call(restored.revision, id(5)))).result as {
    rows: unknown[];
  };
  expect(rows).toHaveLength(2);
  expect(rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: coffee,
        version: 3,
        values: expect.objectContaining({
          [id(4)]: "Coffee paid again",
          [field]: "Private delivery note",
        }),
      }),
      expect.objectContaining({
        id: tea,
        version: 1,
        values: expect.objectContaining({ [id(4)]: "Tea", [field]: null }),
      }),
    ]),
  );
  expect(f.files).toEqual(files);
}, 30_000);

it("adds a required defaulted field through captured approval and keeps row IDs, values and stable operation IDs", async () => {
  const f = await fixture();
  const added = await f.host.action(
    call(f.revision, id(6), { values: { [id(4)]: "Camera" } }, "first"),
  );
  const review = await f.prepare({
    kind: "addField",
    tableId: id(2),
    field: {
      name: "Status",
      type: "select",
      required: true,
      unique: false,
      options: ["New", "Done"],
      default: "New",
    },
  });
  expect(f.host.describe(id(1)).revision).toBe(1);
  const field = review.revision.definition.tables[0]!.fields.at(-1)!;
  expect(
    review.revision.definition.operations.find((op) => op.operationId === id(8))!.fieldIds,
  ).toEqual([id(4)]);
  const next = await approve(f, review);
  const rows = (await f.host.query(call(next.revision, id(5)))).result as {
    rows: Array<{ id: string; version: number; values: Record<string, unknown> }>;
  };
  expect(rows.rows[0]!.id).toBe((added.result as { id: string }).id);
  expect(rows.rows[0]!.values).toMatchObject({ [id(4)]: "Camera", [field.fieldId]: "New" });
  await f.host.action(
    call(
      next.revision,
      id(7),
      { id: rows.rows[0]!.id, expectedVersion: 1, values: { [field.fieldId]: "Done" } },
      "edit",
    ),
  );
  expect(f.files.get("people/operations.js")).toBe(
    generateDatasetSources(definition).files[definition.operationsPath],
  );
  expect(review.preservesAccess).toBe(true);
  // Additive field changes preserve compatible access for earlier revisions.
  const rev1Rows = (await f.host.query(call(f.revision, id(5)))).result as {
    rows: Array<{ id: string; version: number; values: Record<string, unknown> }>;
  };
  expect(rev1Rows.rows).toHaveLength(1);
});

it("refuses a button from a shared view before writing any source", async () => {
  const f = await fixture();
  const written: string[] = [];
  const shareView = {
    shareId: "share-1",
    granterEmail: "owner@example.com",
    genericChatWritable: false,
    grantedSelector: { paths: ["people"], versionId: null, access: "edit" },
  };
  const recipient = createDatasetHandler({
    flushSourceCapture: async () => ({ heldFiles: [], deferredWrites: [] }),
    hostForWorkspace: async () => f.host,
    withWorkspaceOperation: async (_caller, _id, work) =>
      work({
        workspace: { workspaceId: "w", shareView },
        signal: new AbortController().signal,
        assertCurrent() {},
      }),
    withAdapter: async (_workspace, work) => work(f.adapter),
    createSources: async (_workspace, sources) => {
      written.push(...Object.keys(sources));
    },
  });
  await expect(
    recipient("editor", {
      action: "prepareSchemaChange",
      workspaceId: "w",
      datasetPath: "people/dataset.json",
      revision: f.revision.revision,
      revisionSha256: f.revision.revisionSha256,
      change: { kind: "addButton", tableId: id(2), name: "Send receipt" },
    }),
  ).rejects.toThrow("Open the original workspace to manage this Collection.");
  expect(written).toEqual([]);
  expect(f.host.describe(id(1)).revision).toBe(1);
});

it("refuses changed capture, stale revision and missing required defaults while preserving authored rules", async () => {
  const f = await fixture();
  await expect(
    f.prepare({
      kind: "addField",
      tableId: id(2),
      field: { name: "Required", type: "text", required: true, unique: false },
    }),
  ).rejects.toThrow("needs a default");
  await expect(
    f.prepare(
      { kind: "renameField", tableId: id(2), fieldId: id(4), name: "Person" },
      { ...f.revision, revisionSha256: "0".repeat(64) },
    ),
  ).rejects.toThrow("rules changed");
  const artifacts = f.host.approvedArtifacts(id(1));
  const customSource = artifacts.operationSource + "\n// custom";
  const renamed = generateDatasetSchemaChange({
    ...artifacts,
    operationSource: customSource,
    change: { kind: "renameCollection", name: "Guests" },
  });
  expect(renamed.operationSource).toBe(customSource);
  expect(renamed.schemaSql).toBe(artifacts.schemaSql);
  const addition = generateDatasetSchemaChange({
    ...artifacts,
    operationSource: customSource,
    change: {
      kind: "addField",
      tableId: id(2),
      field: { name: "Notes", type: "text", required: false, unique: false },
    },
  });
  expect(addition.operationSource).toBe(customSource);
  expect(addition.definition.operations).toEqual(artifacts.revision.definition.operations);
  let customRulesFailure: unknown;
  try {
    generateDatasetSchemaChange({
      ...artifacts,
      operationSource: customSource,
      change: {
        kind: "changeField",
        tableId: id(2),
        fieldId: id(4),
        type: "number",
        required: true,
      },
    });
  } catch (error) {
    customRulesFailure = error;
  }
  expect(customRulesFailure).toBeInstanceOf(DatasetSchemaChangeError);
  expect(customRulesFailure).toMatchObject({
    message: expect.stringMatching(/custom rules.*people\/operations.js/),
    workspacePaths: ["people/operations.js"],
  });
  f.tamper((paths) => {
    const migration = paths.find((path) => path.endsWith("migration.sql"))!;
    f.files.set(migration, "DELETE FROM people;");
  });
  await expect(f.prepare({ kind: "renameCollection", name: "Guests" })).rejects.toThrow(
    "differs from this review",
  );
  expect(f.host.describe(id(1)).revision).toBe(1);
});

it.each([
  [["9007199254740993"], '1 record holds text that is not a number, such as "9007199254740993"'],
  [["12", "abc", "3.5", "x", "-7"], '2 records hold text that is not a number, such as "abc", "x"'],
])(
  "refuses a conversion that would lose numeric information, naming the values: %j",
  async (values, refusal) => {
    const f = await fixture();
    for (const [index, value] of values.entries())
      await f.host.action(call(f.revision, id(6), { values: { [id(4)]: value } }, `r${index}`));
    await expect(
      f.prepare({
        kind: "changeField",
        tableId: id(2),
        fieldId: id(4),
        type: "number",
        required: true,
      }),
    ).rejects.toMatchObject({
      name: "FieldChangeRefusalError",
      message: `Cannot change Name to a number: ${refusal}. Change those values in Name, then review again.`,
    });
    expect(f.host.describe(id(1)).revision).toBe(1);
  },
);

it.each([
  [1, "1 record has"],
  [2, "2 records have"],
])("refuses to require a field %i record leaves empty", async (empty, refusal) => {
  const optional = {
    ...definition,
    tables: definition.tables.map((table) => ({
      ...table,
      fields: table.fields.map((field) =>
        field.fieldId === id(4) ? { ...field, required: false } : field,
      ),
    })),
  };
  const f = await fixture(optional);
  await f.host.action(call(f.revision, id(6), { values: { [id(4)]: "Ada" } }, "named"));
  for (let index = 0; index < empty; index++)
    await f.host.action(call(f.revision, id(6), { values: {} }, `empty${index}`));
  await expect(
    f.prepare({
      kind: "changeField",
      tableId: id(2),
      fieldId: id(4),
      type: "text",
      required: true,
    }),
  ).rejects.toMatchObject({
    name: "FieldChangeRefusalError",
    message: `Cannot make Name required: ${refusal} no Name. Fill them in, then review again.`,
  });
  expect(f.host.describe(id(1)).revision).toBe(1);
});

it("converts text grouped in thousands, as a Number cell reads it", async () => {
  const f = await fixture({
    ...definition,
    tables: definition.tables.map((table) => ({
      ...table,
      fields: table.fields.map((field) =>
        field.fieldId === id(4) ? { ...field, default: "1,000" } : field,
      ),
    })),
  });
  for (const [index, value] of ["1,000", "12", "-2,500.5"].entries())
    await f.host.action(call(f.revision, id(6), { values: { [id(4)]: value } }, `r${index}`));
  const review = await f.prepare({
    kind: "changeField",
    tableId: id(2),
    fieldId: id(4),
    type: "number",
    required: true,
  });
  expect(
    review.revision.definition.tables[0]!.fields.find((field) => field.fieldId === id(4)),
  ).toMatchObject({ type: "number", default: 1000 });
});

it("reads text as a German Number cell does when the app writes numbers the German way", async () => {
  const f = await fixture(definition, false, { group: ".", decimal: "," });
  for (const [index, value] of ["1.234", "1,234"].entries())
    await f.host.action(call(f.revision, id(6), { values: { [id(4)]: value } }, `r${index}`));
  await expect(
    f.prepare({
      kind: "changeField",
      tableId: id(2),
      fieldId: id(4),
      type: "number",
      required: true,
    }),
  ).rejects.toThrow('1 record holds text that is not a number, such as "1,234"');
});

it("captures remote schema changes without opening the fenced local store and binds approval to the caller", async () => {
  const f = await fixture(definition, true);
  const review = await f.prepare({ kind: "renameCollection", name: "Remote people" });
  const input = {
    action: "approveMigration",
    workspaceId: "w",
    preparationId: review.preparationId,
    revisionSha256: review.revision.revisionSha256,
    approvalDigest: review.approvalDigest,
  };
  const page = {
    action: "migrationPreviewPage",
    workspaceId: "w",
    preparationId: review.preparationId,
    limit: 1,
  };
  await expect(f.handler("another owner session", page)).rejects.toThrow(/review expired/);
  expect(await f.handler("owner", page)).toMatchObject({
    kind: "migration-preview-page",
    changes: [],
    nextCursor: null,
  });
  await expect(f.handler("another owner session", input)).rejects.toThrow(/review expired/);
  const changed = await approve(f, review);
  expect(changed.revision.definition.name).toBe("Remote people");
  await expect(f.handler("owner", input)).rejects.toThrow(/review expired/);
});

it("previews one list again and again, and approves only the latest preview", async () => {
  const f = await fixture();
  const rename = (n: number) => f.prepare({ kind: "renameCollection", name: `Guests ${n}` });
  const earlier: Array<Awaited<ReturnType<typeof rename>>> = [];
  for (let n = 1; n <= 8; n++) earlier.push(await rename(n));
  const latest = await rename(9);
  for (const review of earlier) await expect(approve(f, review)).rejects.toThrow(/review expired/);
  expect(f.host.describe(id(1)).revision).toBe(1);
  const changed = await approve(f, latest);
  expect(changed.revision.definition.name).toBe("Guests 9");
});

it("keeps a review while the host has not replaced it", async () => {
  const f = await fixture();
  const review = await f.prepare({ kind: "renameCollection", name: "Guests" });
  const prepareFiles = (datasetPath: string) =>
    f.handler("owner", { action: "prepareMigration", workspaceId: "w", datasetPath });
  // The host refuses rules that do not compile before it drops the earlier review.
  const rules = f.files.get("people/operations.js")!;
  f.files.set("people/operations.js", "globalThis.operations = {");
  await expect(prepareFiles("people/dataset.json")).rejects.toThrow(/syntax error/);
  f.files.set("people/operations.js", rules);
  // A review of another list leaves this one alone.
  const places: DatasetDefinition = {
    ...structuredClone(definition),
    datasetId: id(31),
    name: "Places",
    schemaPath: "places/schema.sql",
    operationsPath: "places/operations.js",
  };
  for (const [path, source] of Object.entries(generateDatasetSources(places).files))
    f.files.set(path, source);
  const first = await f.host.prepare({ descriptorPath: "places/dataset.json", adapter: f.adapter });
  await f.host.approve({
    preparationId: first.preparationId,
    revisionSha256: first.revision.revisionSha256,
  });
  await expect(prepareFiles("places/dataset.json")).resolves.toMatchObject({
    kind: "migration-prepared",
  });
  const changed = await approve(f, review);
  expect(changed.revision.definition.name).toBe("Guests");
});

it.each(["changeCredentials"] as const)("refuses a saved review after %s", async (change) => {
  const f = await fixture(definition, true);
  const review = await f.prepare({ kind: "renameCollection", name: "Remote people" });
  f[change]();
  await expect(approve(f, review)).rejects.toThrow(/review expired/);
  expect(f.host.describe(id(1)).revision).toBe(1);
});

it.each([true])(
  "reviews public relation choices on the current authority before activating them (remote=%s)",
  async (remote) => {
    const initial = structuredClone(definition);
    initial.tables[0]!.fields.push({
      fieldId: id(10),
      name: "Referral",
      sqlColumn: "referral",
      type: "relation",
      required: false,
      unique: false,
      relation: { datasetId: id(1), tableId: id(2), fieldId: id(3), many: false },
    });
    const f = await fixture(initial, remote);
    const added = await f.host.action(
      call(f.revision, id(6), { values: { [id(4)]: "Ada" } }, "relation-choice-record"),
    );
    const result = await f.handler("owner", {
      action: "prepareRelationChoices",
      workspaceId: "w",
      datasetPath: "people/dataset.json",
      revision: f.revision.revision,
      revisionSha256: f.revision.revisionSha256,
      tableId: id(2),
      fieldId: id(10),
      labelFieldId: id(4),
    });
    if (result.kind !== "migration-prepared") throw Error("Expected explicit choice review");
    await expect(
      resolveDatasetAddress(f.adapter, "w", "people/dataset.json", new AbortController().signal),
    ).resolves.toBe(id(1));
    const choice = result.revision.definition.operations.at(-1)!;
    expect(choice).toMatchObject({ access: "link", readOnly: true, fieldIds: [id(3), id(4)] });
    expect(f.host.approvedArtifacts(id(1)).revision.revisionSha256).toBe(f.revision.revisionSha256);
    expect(
      result.operationSource.startsWith(
        generateDatasetSources(initial).files[initial.operationsPath]!,
      ),
    ).toBe(true);
    const next = await approve(f, result);
    const response = await f.host.query(
      call(next.revision, choice.operationId, { limit: 10 }, "relation-choice-read"),
    );
    expect(response.result).toEqual({
      rows: [
        {
          id: (added.result as { id: string }).id,
          values: { [id(3)]: (added.result as { id: string }).id, [id(4)]: "Ada" },
        },
      ],
      nextCursor: null,
    });
    expect(
      next.revision.definition.operations.slice(0, f.revision.definition.operations.length),
    ).toEqual(f.revision.definition.operations);
  },
);

it("changes a joined workspace's Collection rules on its server as an Admin, editing this copy's rule files in place", async () => {
  const f = await fixture();
  const server = "owner-workspace",
    signal = new AbortController().signal;
  const onServer = <T extends { workspaceId: string }>(value: T) => {
    if (value.workspaceId !== server) throw new Error("Sent to another workspace's server.");
    return { ...value, workspaceId: "w" };
  };
  const governed = {
    approvedArtifacts: async (datasetId: string) => {
      const approved = await f.host.approvedArtifacts(datasetId);
      return { ...approved, cursor: { ...approved.cursor, workspaceId: server } };
    },
    prepareMigrationCandidate: async (
      value: Parameters<LocalDatasetHost["prepareMigrationCandidate"]>[0],
    ) => {
      const candidate = await f.host.prepareMigrationCandidate({
        ...onServer(value),
        expected: onServer(value.expected),
      });
      return { ...candidate, expected: { ...candidate.expected, workspaceId: server } };
    },
    approveMigrationCandidate: async (
      value: Parameters<LocalDatasetHost["approveMigrationCandidate"]>[0],
    ) => {
      const result = await f.host.approveMigrationCandidate(onServer(value));
      return { ...result, cursor: { ...result.cursor, workspaceId: server } };
    },
    discardMigrationCandidate: (
      value: Parameters<LocalDatasetHost["discardMigrationCandidate"]>[0],
    ) => f.host.discardMigrationCandidate(onServer(value)),
    migrationPreviewPage: (value: Parameters<LocalDatasetHost["migrationPreviewPage"]>[0]) =>
      f.host.migrationPreviewPage(onServer(value)),
  };
  const sent: string[][] = [];
  const admin = createDatasetHandler({
    flushSourceCapture: async () => ({ heldFiles: [], deferredWrites: [] }),
    hostForWorkspace: async () => {
      throw new Error("Unexpected local store.");
    },
    namedDataForWorkspace: async () =>
      ({
        governance: () => ({ workspaceId: server, data: governed }),
      }) as unknown as import("./namedDataset").NamedDatasetData,
    withWorkspaceOperation: async (_caller, _id, work) =>
      work({
        workspace: { workspaceId: "w", shareView: { shareId: "s" } },
        signal,
        assertCurrent() {},
      }),
    withMainVersionLock: async () => {
      throw new Error("Unexpected version lock.");
    },
    withAdapter: async (_workspace, work) => work(f.adapter),
    createSources: async () => {
      throw new Error("Unexpected source creation.");
    },
    writeSharedSources: async (_workspace, sources) => {
      sent.push(Object.keys(sources).sort());
      for (const [path, source] of Object.entries(sources)) f.files.set(path, source);
      invalidateDatasetAddresses({ workspaceId: "w" });
    },
  });
  const review = await admin("admin", {
    action: "prepareSchemaChange",
    workspaceId: "w",
    datasetPath: "people/dataset.json",
    revision: f.revision.revision,
    revisionSha256: f.revision.revisionSha256,
    change: { kind: "renameCollection", name: "Guests" },
  });
  if (review.kind !== "migration-prepared") throw new Error("Expected a review");
  expect(review.expected.workspaceId).toBe("w");
  expect((review.candidate as { expected: { workspaceId: string } }).expected.workspaceId).toBe(
    "w",
  );
  const [paths] = sent;
  expect(paths).toEqual(
    expect.arrayContaining(["people/dataset.json", "people/schema.sql", "people/operations.js"]),
  );
  expect(paths).toHaveLength(4);
  expect(JSON.parse(f.files.get("people/dataset.json")!)).toMatchObject({
    name: "Guests",
    schemaPath: "people/schema.sql",
    operationsPath: "people/operations.js",
  });
  const changed = await admin("admin", {
    action: "approveMigration",
    workspaceId: "w",
    preparationId: review.preparationId,
    revisionSha256: review.revision.revisionSha256,
    approvalDigest: review.approvalDigest,
  });
  expect(changed).toMatchObject({ kind: "migrated", revision: { revision: 2 } });
  expect(f.host.describe(id(1)).name).toBe("Guests");
  await expect(
    admin("admin", { action: "archive", workspaceId: "w", datasetPath: "people/dataset.json" }),
  ).rejects.toThrow("Open the original workspace to manage this Collection.");
});

it("refuses to change a field that keeps each person's records separate", () => {
  const ruled = structuredClone(definition);
  ruled.tables[0]!.fields.push({
    fieldId: id(20),
    name: "Placed by",
    sqlColumn: "placed_by",
    type: "text",
    required: false,
    unique: false,
  });
  ruled.operations.find((operation) => operation.name === "submit")!.rowStamp = {
    fieldId: id(20),
    value: "caller.id",
  };
  const generated = generateDatasetSources(ruled);
  const sources = {
    schemaSql: generated.files[ruled.schemaPath]!,
    operationSource: generated.files[ruled.operationsPath]!,
  };
  const revision = describeDatasetRevision({
    definition: generated.definition,
    revision: 1,
    ...sources,
  });
  for (const required of [false, true])
    expect(() =>
      generateDatasetSchemaChange({
        revision,
        ...sources,
        change: { kind: "changeField", tableId: id(2), fieldId: id(20), type: "text", required },
      }),
    ).toThrow("Placed by keeps each person's records separate. Remove its row rules");
});

it("changes a field after a field is added to a Collection with a vector", async () => {
  const withVector = structuredClone(definition);
  withVector.tables[0]!.fields.push({
    fieldId: id(20),
    name: "Embedding",
    sqlColumn: "embedding",
    type: "vector",
    dimensions: 3,
    required: false,
    unique: false,
  });
  const f = await fixture(withVector);
  const artifacts = f.host.approvedArtifacts(id(1));
  const added = generateDatasetSchemaChange({
    ...artifacts,
    change: {
      kind: "addField",
      tableId: id(2),
      field: { name: "Notes", type: "text", required: false, unique: false },
    },
  });
  const changed = generateDatasetSchemaChange({
    revision: { ...artifacts.revision, definition: added.definition },
    schemaSql: added.schemaSql,
    operationSource: added.operationSource,
    change: { kind: "changeField", tableId: id(2), fieldId: id(4), type: "text", required: false },
  });
  expect(changed.summary).toContain("Name");
});

it("names the storage limit and what is in use when storage stops a field change", async () => {
  const f = await fixture(definition, false, undefined, 1536 * 1024);
  const error = await f
    .prepare({
      kind: "addField",
      tableId: id(2),
      field: { name: "Notes", type: "text", required: false, unique: false },
    })
    .catch((caught: unknown) => caught);
  // What the window reads from the error main sends.
  expect(readError(ipcWireError(error)).words).toMatch(
    /^Collection storage is full: this change needs \d+\.\d MB, and \d+\.\d MB of the 1\.5 MB limit is in use\./,
  );
});

async function withNotes(remote = false) {
  const f = await fixture(definition, remote);
  await f.host.action(call(f.revision, id(6), { values: { [id(4)]: "Camera" } }, "existing"));
  const added = await approve(
    f,
    await f.prepare({
      kind: "addField",
      tableId: id(2),
      field: { name: "Notes", type: "text", required: false, unique: false },
    }),
  );
  const fieldId = added.revision.definition.tables[0]!.fields.at(-1)!.fieldId;
  const remove = (checkUnused = true) =>
    f.prepare({ kind: "removeField", tableId: id(2), fieldId }, undefined, checkUnused);
  const apply = (
    review: Awaited<ReturnType<typeof remove>>,
    agent: { depth: number } | null = null,
  ) =>
    f.handler(
      "owner",
      {
        action: "approveMigration",
        workspaceId: "w",
        preparationId: review.preparationId,
        revisionSha256: review.revision.revisionSha256,
        approvalDigest: review.approvalDigest,
        onlyIfUnused: true,
      },
      agent,
    );
  return { ...f, remove, apply, fieldId, added };
}

it("conditionally removes a generated owner-only null column without relaxing access compatibility", async () => {
  const f = await withNotes();
  const removal = await f.remove();
  expect(removal.preservesAccess).toBe(false);
  expect(removal.unusedField).toEqual(f.fieldId);
  expect(DesktopDatasetResult.parse(removal)).toEqual(removal);
  expect(DatasetResult.safeParse(removal).success).toBe(false);
  expect(await f.apply(removal)).toMatchObject({
    kind: "migrated",
    cursor: { revision: removal.expected.revision + 1 },
  });
});

const addDate = {
  kind: "addField",
  tableId: id(2),
  field: { name: "Date", type: "date", required: false, unique: false },
} as const;

it.each([0, 101])(
  "undoes the first Date on a canvas list with %i records, including new owner operations",
  async (rows) => {
    const fresh = structuredClone(definition);
    fresh.operations.pop();
    for (const op of fresh.operations) op.access = op.kind === "create" ? "link" : "helper";
    const f = await fixture(fresh);
    for (let i = 0; i < rows; i++)
      await f.host.action(
        call(f.revision, id(6), { values: { [id(4)]: "Order " + i } }, "row-" + i),
      );
    const prepared = await f.prepare(addDate, undefined, true);
    const date = prepared.revision.definition.tables[0]!.fields.at(-1)!;
    expect(prepared.unusedField).toBe(date.fieldId);
    expect(prepared.revision.definition.operations).toHaveLength(fresh.operations.length + 3);
    expect(DesktopDatasetResult.parse(prepared)).toEqual(prepared);
    expect(DatasetResult.safeParse(prepared).success).toBe(false);
    if (!rows) {
      const altered = structuredClone(prepared);
      const copy = altered.revision.definition.operations.find((op) =>
        op.fieldIds.includes(date.fieldId),
      )!;
      copy.fieldIds = [date.fieldId];
      expect(
        await onlyNullColumnChange(
          altered,
          { fieldId: date.fieldId, addedDate: true },
          async () => {
            throw Error("Unexpected continuation");
          },
          AbortSignal.timeout(5000),
        ),
      ).toBe(false);
    }
    const added = await approve(f, prepared, true);
    const request = {
      action: "prepareHistoryRestore",
      workspaceId: "w",
      datasetPath: "people/dataset.json",
      expectedDatasetId: id(1),
      revision: added.revision.revision,
      revisionSha256: added.revision.revisionSha256,
      changedRevisionSha256: added.revision.revisionSha256,
      targetRevisionSha256: f.revision.revisionSha256,
      undoRemoval: prepared.preparationId,
    };
    await expect(f.handler("other", request)).rejects.toThrow();
    const files = new Map(f.files);
    const undo = await f.handler("owner", request);
    if (undo.kind !== "migration-prepared") throw Error("Expected Undo");
    expect(undo.candidate.restore?.revision).toBe(prepared.expected.revision);
    expect(undo.expected).toEqual(added.cursor);
    await expect(f.handler("owner", request)).rejects.toThrow();
    const restored = await approve(f, undo, true);
    expect(restored.revision.definition).toEqual(f.revision.definition);
    expect(f.files).toEqual(files);
    const again = await f.prepare(addDate, undefined, true);
    expect(again.unusedField).toBeDefined();
    expect(again.candidate.preview.tables[0]!.beforeRows).toBe(rows);
  },
  30000,
);

it("requires the first date to be visible, optional and unused", async () => {
  const f = await fixture();
  const ordinary = await f.prepare(addDate);
  expect(ordinary.unusedField).toBeUndefined();
  const review = await f.prepare(addDate, undefined, true);
  expect(review.unusedField).toBeDefined();
  const added = await approve(f, review, true);
  expect(
    (
      await f.prepare(
        { ...addDate, field: { ...addDate.field, name: "Due" } },
        added.revision,
        true,
      )
    ).unusedField,
  ).toBeUndefined();
  const hidden = structuredClone(definition);
  hidden.operations.unshift({
    ...hidden.operations[0]!,
    operationId: id(29),
    name: "other",
    access: "helper",
  });
  const h = await fixture(hidden);
  expect((await h.prepare(addDate, undefined, true)).unusedField).toBeUndefined();
});

async function removedNotes() {
  const f = await withNotes();
  const review = await f.remove();
  const result = await f.apply(review);
  if (result.kind !== "migrated") throw Error("Expected removal");
  const undo = {
    action: "prepareHistoryRestore",
    datasetPath: "people/dataset.json",
    expectedDatasetId: id(1),
    workspaceId: "w",
    revision: result.revision.revision,
    revisionSha256: result.revision.revisionSha256,
    changedRevisionSha256: result.revision.revisionSha256,
    targetRevisionSha256: review.previousRevision.revisionSha256,
    undoRemoval: review.preparationId,
  };
  const prepareUndo = async () => {
    const prepared = await f.handler("owner", undo);
    if (prepared.kind !== "migration-prepared") throw Error("Expected checkpoint restore");
    return prepared;
  };
  const write = () =>
    f.host.action(call(result.revision, id(6), { values: { [id(4)]: "Book" } }, "new-record"));
  return { ...f, undo, prepareUndo, write, result, review };
}

it("restores only the approved removal's exact predecessor once, with its original field ID", async () => {
  const f = await removedNotes();
  await expect(f.handler("other", f.undo)).rejects.toThrow();
  const undo = await f.prepareUndo();
  expect(undo.candidate.restore?.revision).toBe(f.review.expected.revision);
  expect(undo.expected).toEqual(f.result.cursor);
  await expect(f.prepareUndo()).rejects.toThrow();
  await expect(approve(f, undo)).rejects.toThrow();
  expect(await f.apply(undo)).toMatchObject({
    kind: "migrated",
    revision: { definition: f.added.revision.definition },
  });
});

it.each(["before", "during"])(
  "a record saved %s Undo wins without generating fallback files",
  async (when) => {
    const f = await removedNotes();
    const files = new Map(f.files);
    const undo = when === "during" ? await f.prepareUndo() : null;
    await f.write();
    const current = f.host.approvedArtifacts(id(1)).cursor;
    await expect(undo ? f.apply(undo) : f.prepareUndo()).rejects.toThrow(/changed|undo/i);
    expect(f.files).toEqual(files);
    expect(f.host.approvedArtifacts(id(1)).cursor).toEqual(current);
  },
);

it("refuses direct Undo after the caller's credentials change", async () => {
  const f = await removedNotes();
  f.changeCredentials();
  await expect(f.prepareUndo()).rejects.toThrow(/undo/i);
  expect(f.host.approvedArtifacts(id(1)).cursor).toEqual(f.result.cursor);
});

it("checks private access and saved drafts again when undoing", async () => {
  const f = await removedNotes();
  const undo = await f.prepareUndo();
  f.policy.drafts = true;
  await expect(f.apply(undo)).rejects.toThrow(/review/i);
  expect(f.host.approvedArtifacts(id(1)).cursor).toEqual(f.result.cursor);
});

it("skips unused field checks unless the window requests them", async () => {
  const f = await withNotes();
  const versions = vi.spyOn(f.adapter, "listVersions");
  const review = await f.remove(false);
  expect(versions).not.toHaveBeenCalled();
  expect(review.unusedField).toBeUndefined();
  expect(DatasetResult.parse(review)).toEqual(review);
  await expect(f.apply(review)).rejects.toThrow(/review/i);
  expect(await approve(f, review)).toMatchObject({ kind: "migrated" });
});

it("checks for other versions again at approval, including archived versions", async () => {
  const f = await withNotes();
  const review = await f.remove();
  expect(review.unusedField).toBe(f.fieldId);
  const [main] = await f.adapter.listVersions({ workspaceId: "w" });
  const draft = {
    ...main!,
    id: "draft",
    kind: "named" as const,
    name: "Draft",
    madeFromVersionId: "main",
  };
  f.adapter.listVersions = async ({ includeArchived }) =>
    includeArchived ? [main!, { ...draft, archivedAtMs: 2 }] : [main!];
  await expect(f.apply(review)).rejects.toThrow(/review/i);
  expect(f.host.approvedArtifacts(id(1)).cursor).toEqual(review.expected);
  expect((await f.remove()).unusedField).toBeUndefined();
  f.adapter.listVersions = async () => [main!, draft];
  expect((await f.remove()).unusedField).toBeUndefined();
});

it("keeps an ordinary review when a saved view becomes unreadable before approval", async () => {
  const f = await withNotes();
  const review = await f.remove();
  expect(review.unusedField).toBe(f.fieldId);
  const dir = join(f.root, "collection-views", id(1));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, id(2) + ".json"), "{");
  await expect(f.apply(review)).rejects.toThrow(/review this field removal again/i);
  expect(f.host.approvedArtifacts(id(1)).cursor).toEqual(review.expected);
  expect((await f.remove()).unusedField).toBeUndefined();
});

it("rechecks saved work before a conditional approval and keeps ordinary review available", async () => {
  const f = await withNotes();
  const review = await f.remove();
  expect(review.unusedField).toBe(f.fieldId);
  await mkdir(join(f.root, "elsewhere"));
  await writeFile(join(f.root, "elsewhere", "automations.yaml"), "version: 1");
  await expect(f.apply(review)).rejects.toThrow(/review/i);
  expect(f.host.approvedArtifacts(id(1)).cursor).toEqual(review.expected);
  await expect(
    f.host.migrationPreviewPage({
      workspaceId: "w",
      datasetId: id(1),
      candidateId: review.candidate.candidateId,
    }),
  ).rejects.toThrow(/preview/i);
  const again = await f.remove();
  expect(again.unusedField).toBeUndefined();
  await expect(f.apply(again)).rejects.toThrow(/review/i);
  expect(await approve(f, await f.remove())).toMatchObject({ kind: "migrated" });
});

it.each(["remove", "restore"])(
  "checks grants inside the journal transaction when approving %s",
  async (mode) => {
    const f = await withNotes();
    const removal = await f.remove();
    expect(removal.unusedField).toBe(f.fieldId);
    const prepareRecovery = async () => {
      const removed = await approve(f, removal, true);
      await f.host.action(call(removed.revision, id(6), { values: { [id(4)]: "Later" } }, "later"));
      const review = await f.handler("owner", {
        action: "prepareHistoryRestore",
        workspaceId: "w",
        datasetPath: "people/dataset.json",
        revision: removed.revision.revision,
        revisionSha256: removed.revision.revisionSha256,
        changedRevisionSha256: removed.revision.revisionSha256,
        targetRevisionSha256: f.added.revision.revisionSha256,
        reviewRemovedField: true,
      });
      if (review.kind !== "migration-prepared") throw Error("Expected a review");
      expect(review.candidate.restoredField).toBe(f.fieldId);
      return review;
    };
    const review = mode === "restore" ? await prepareRecovery() : removal;
    const read = f.host.approvedArtifacts;
    const db = new DatabaseSync(join(f.root, ".dohc", "local", "datasets", "state.sqlite"));
    try {
      vi.spyOn(f.host, "approvedArtifacts").mockImplementationOnce((datasetId) => {
        const head = read(datasetId);
        db.prepare("INSERT INTO dohc_dataset_data_grants VALUES(?,?,?,?,?)").run(
          "w",
          id(1),
          "new-reader",
          JSON.stringify({
            revision: f.revision.revision,
            revisionSha256: f.revision.revisionSha256,
            operationIds: [id(5)],
            discover: true,
          }),
          "reader-token",
        );
        return head;
      });
      await expect(approve(f, review, mode === "remove")).rejects.toThrow(/review/i);
      expect(f.host.privateList(id(1))).toBe(false);
      expect(read(id(1)).cursor).toEqual(review.expected);
      if (mode === "remove") expect((await f.remove()).unusedField).toBeUndefined();
    } finally {
      db.close();
    }
  },
);

it("refuses a changed record and a replay without losing the newer value", async () => {
  const f = await withNotes();
  const review = await f.remove();
  await f.host.action(
    call(
      f.added.revision,
      id(6),
      { values: { [id(4)]: "Book", [f.fieldId]: "Keep me" } },
      "new-record",
    ),
  );
  const after = f.host.approvedArtifacts(id(1)).cursor;
  await expect(f.apply(review)).rejects.toMatchObject({ name: "FieldReviewRequiredError" });
  await expect(f.apply(review)).rejects.toThrow(/expired/);
  expect(f.host.approvedArtifacts(id(1)).cursor).toEqual(after);
  expect((await f.remove()).unusedField).toBeUndefined();
});

it("requires a private owner at both ends and keeps review for drafts", async () => {
  const f = await withNotes();
  const review = await f.remove();
  expect(review.unusedField).toBe(f.fieldId);
  await expect(f.apply(review, { depth: 0 })).rejects.toThrow(/review/i);
  f.policy.drafts = true;
  expect((await f.remove()).unusedField).toBeUndefined();
  f.policy.drafts = false;
  const next = await f.remove();
  f.policy.local = false;
  await expect(f.apply(next)).rejects.toThrow(/review/i);
  expect(f.host.approvedArtifacts(id(1)).cursor).toEqual(review.expected);
});

it("never forwards a conditional approval to the remote authority", async () => {
  const f = await withNotes(true);
  const review = await f.remove();
  expect(review.unusedField).toBeUndefined();
  await expect(f.apply(review)).rejects.toThrow(/review/i);
  expect(f.host.approvedArtifacts(id(1)).cursor).toEqual(review.expected);
});
it("includes deleted canvases, implicit calendar fields, staged work and saved views, while allowing a list icon", async () => {
  const f = await fixture();
  const field = { datasetId: id(1), tableId: id(2), fieldId: id(4) };
  const unused = () => noSavedFieldUses(f.root, field, AbortSignal.timeout(5000));
  const folder = join(f.root, "collection-views", id(1));
  await mkdir(folder, { recursive: true });
  const views = (saved: unknown[]) =>
    writeFile(
      join(folder, id(2) + ".json"),
      JSON.stringify({
        formatVersion: 1,
        datasetId: id(1),
        tableId: id(2),
        icon: "📦",
        views: saved,
      }),
    );
  await views([
    {
      viewId: id(9),
      name: "By name",
      kind: "table",
      search: "",
      filters: [],
      sort: { fieldId: id(4), direction: "asc" },
    },
  ]);
  expect(await unused()).toBe(false);
  await views([]);
  expect(await unused()).toBe(true);
  const canvas = join(f.root, "canvas-" + id(11));
  await mkdir(canvas);
  const layout = join(canvas, "canvas.dohc.json");
  await writeFile(layout, "{");
  await expect(unused()).rejects.toThrow();
  const writeCard = (view: unknown) =>
    writeFile(
      layout,
      JSON.stringify({
        version: 1,
        id: id(11),
        title: "Shop",
        channelName: "Shop",
        roomId: null,
        deleted: true,
        cards: [
          {
            id: id(12),
            reference: "x".repeat(43),
            z: 0,
            bounds: { x: 0, y: 0, width: 300, height: 300 },
            view,
          },
        ],
      }),
    );
  await writeCard({ kind: "calendar" });
  expect(await unused()).toBe(false);
  const dateUnused = () =>
    noSavedFieldUses(f.root, { ...field, addedDate: true }, AbortSignal.timeout(5000));
  expect(await dateUnused()).toBe(true);
  await writeCard({ kind: "calendar", sort: { fieldId: field.fieldId, direction: "asc" } });
  expect(await dateUnused()).toBe(false);
  await writeCard({ kind: "calendar", filters: [{ fieldId: field.fieldId, value: null }] });
  expect(await dateUnused()).toBe(false);
  await writeCard({ kind: "calendar", field: field.fieldId });
  expect(await dateUnused()).toBe(false);
  await writeCard({ kind: "board" });
  expect(await dateUnused()).toBe(false);
  await writeCard({ kind: "table", filters: [{ fieldId: id(4), value: null }] });
  expect(await unused()).toBe(false);
  await writeCard({ kind: "table" });
  expect(await unused()).toBe(true);
  const stage = join(f.root, ".dohc", "local", "staged-apps");
  await mkdir(stage, { recursive: true, mode: 0o700 });
  await writeFile(join(stage, "broken"), "");
  expect(await unused()).toBe(false);
});

it("rejects a preview changing a surviving value or a non-owner action", async () => {
  const f = await withNotes();
  const review = await f.remove();
  const check = () =>
    onlyNullColumnChange(
      review,
      { fieldId: f.fieldId },
      async () => {
        throw Error("Unexpected continuation");
      },
      AbortSignal.timeout(5000),
    );
  expect(await check()).toBe(true);
  const row = review.candidate.preview.firstPage.changes[0]!.after!;
  const value = row.name!;
  row.name = "Changed";
  expect(await check()).toBe(false);
  row.name = value;
  review.previousRevision.definition.operations
    .find((op) => op.access === "link")!
    .fieldIds.push(f.fieldId);
  expect(await check()).toBe(false);
});

it.each([true, false])(
  "checks every page for saved empty strings (saved=%s)",
  async (saved) => {
    const f = await withNotes();
    for (let n = 1; n <= 100; n++)
      await f.host.action(
        call(
          f.added.revision,
          id(6),
          {
            values: { [id(4)]: "Camera " + n, ...(saved && n === 100 ? { [f.fieldId]: "" } : {}) },
          },
          "row-" + n,
        ),
      );
    const removal = await f.remove();
    expect(removal.candidate.preview.firstPage.nextCursor).not.toBeNull();
    expect(removal.candidate.preview.tables[0]!.beforeRows).toBe(101);
    if (!saved) {
      expect(removal.unusedField).toBe(f.fieldId);
      expect(await f.apply(removal)).toMatchObject({ kind: "migrated" });
      return;
    }
    expect(removal.unusedField).toBeUndefined();
    await expect(f.apply(removal)).rejects.toThrow(/review/i);
  },
  30000,
);

it("removes a column field and a button natively, while refusing primary key removal", async () => {
  const f = await fixture();
  const addedRow = await f.host.action(
    call(f.revision, id(6), { values: { [id(4)]: "Camera" } }, "row-1"),
  );
  // Add an optional field and a button, then remove both.
  const addFieldReview = await f.prepare({
    kind: "addField",
    tableId: id(2),
    field: { name: "Notes", type: "text", required: false, unique: false },
  });
  const rev2 = (await approve(f, addFieldReview)).revision;
  const noteFieldId = rev2.definition.tables[0]!.fields.at(-1)!.fieldId;
  const addBtnReview = await f.prepare(
    { kind: "addButton", tableId: id(2), name: "Archive" },
    rev2,
  );
  const rev3 = (await approve(f, addBtnReview)).revision;
  const buttonFieldId = rev3.definition.tables[0]!.fields.at(-1)!.fieldId;

  // Removing a button runs SELECT 1; and keeps operation source intact.
  const removeBtnReview = await f.prepare(
    { kind: "removeField", tableId: id(2), fieldId: buttonFieldId },
    rev3,
  );
  expect(removeBtnReview.migrationSql.trim()).toBe("SELECT 1;");
  const rev4 = (await approve(f, removeBtnReview)).revision;
  expect(rev4.definition.tables[0]!.fields.some((field) => field.fieldId === buttonFieldId)).toBe(
    false,
  );

  // Removing a column field rebuilds the table, preserves existing row IDs/values, and drops it from operations.
  const removeColReview = await f.prepare(
    { kind: "removeField", tableId: id(2), fieldId: noteFieldId },
    rev4,
  );
  const rev5 = (await approve(f, removeColReview)).revision;
  expect(rev5.definition.tables[0]!.fields.some((field) => field.fieldId === noteFieldId)).toBe(
    false,
  );
  expect(rev5.definition.operations.some((op) => op.fieldIds.includes(noteFieldId))).toBe(false);
  const rows = (await f.host.query(call(rev5, id(5)))).result as {
    rows: Array<{ id: string; values: Record<string, unknown> }>;
  };
  expect(rows.rows).toHaveLength(1);
  expect(rows.rows[0]!.id).toBe((addedRow.result as { id: string }).id);
  expect(rows.rows[0]!.values[id(4)]).toBe("Camera");

  // Removing the primary key is refused.
  await expect(
    f.prepare({ kind: "removeField", tableId: id(2), fieldId: id(3) }, rev5),
  ).rejects.toThrow("The record ID cannot be removed.");
});

it("edits select and multi-select options natively and refuses removing in-use options", async () => {
  const f = await fixture();
  const addSelect = await f.prepare({
    kind: "addField",
    tableId: id(2),
    field: {
      name: "Stage",
      type: "select",
      required: false,
      unique: false,
      options: ["Open", "Closed"],
    },
  });
  const rev2 = (await approve(f, addSelect)).revision;
  const stageFieldId = rev2.definition.tables[0]!.fields.at(-1)!.fieldId;
  const addTags = await f.prepare(
    {
      kind: "addField",
      tableId: id(2),
      field: {
        name: "Tags",
        type: "multi-select",
        required: false,
        unique: false,
        options: ["Alpha", "Beta"],
      },
    },
    rev2,
  );
  const rev3 = (await approve(f, addTags)).revision;
  const tagsFieldId = rev3.definition.tables[0]!.fields.at(-1)!.fieldId;

  await f.host.action(
    call(
      rev3,
      id(6),
      { values: { [id(4)]: "Item 1", [stageFieldId]: "Open", [tagsFieldId]: ["Alpha"] } },
      "row-opt-1",
    ),
  );

  // Adding a select option containing a comma succeeds and preserves access.
  const addChoice = await f.prepare(
    {
      kind: "changeField",
      tableId: id(2),
      fieldId: stageFieldId,
      type: "select",
      required: false,
      options: ["Open", "In, review", "Closed"],
    },
    rev3,
  );
  expect(addChoice.preservesAccess).toBe(true);
  const rev4 = (await approve(f, addChoice)).revision;

  // Removing an unused select option ("Closed") succeeds.
  const removeUnused = await f.prepare(
    {
      kind: "changeField",
      tableId: id(2),
      fieldId: stageFieldId,
      type: "select",
      required: false,
      options: ["Open", "In, review"],
    },
    rev4,
  );
  expect(removeUnused.preservesAccess).toBe(false);
  const rev5 = (await approve(f, removeUnused)).revision;

  // Removing an in-use select option ("Open") is refused with FieldChangeRefusalError.
  await expect(
    f.prepare(
      {
        kind: "changeField",
        tableId: id(2),
        fieldId: stageFieldId,
        type: "select",
        required: false,
        options: ["In, review"],
      },
      rev5,
    ),
  ).rejects.toThrow(
    /Cannot remove options from Stage: 1 record uses a removed option, such as "Open"/,
  );

  // Removing an in-use multi-select option ("Alpha") is refused via recursive CTE guard.
  await expect(
    f.prepare(
      {
        kind: "changeField",
        tableId: id(2),
        fieldId: tagsFieldId,
        type: "multi-select",
        required: false,
        options: ["Beta"],
      },
      rev5,
    ),
  ).rejects.toThrow(/Cannot remove options from Tags: 1 record uses a removed option/);

  // Removing an unused multi-select option ("Beta") succeeds with both non-empty and empty [] rows.
  await f.host.action(
    call(rev5, id(6), { values: { [id(4)]: "Item 2", [tagsFieldId]: [] } }, "row-opt-empty"),
  );
  const removeUnusedMulti = await f.prepare(
    {
      kind: "changeField",
      tableId: id(2),
      fieldId: tagsFieldId,
      type: "multi-select",
      required: false,
      options: ["Alpha"],
    },
    rev5,
  );
  await approve(f, removeUnusedMulti);

  // A multi-select column literally named "n" must not be shadowed by positions(n) in the recursive CTE.
  const nDef = structuredClone(definition);
  nDef.tables[0]!.fields.push({
    fieldId: id(40),
    name: "N",
    sqlColumn: "n",
    type: "multi-select",
    required: false,
    unique: false,
    options: ["A", "B"],
  });
  for (const op of nDef.operations) {
    if (op.access === "owner" && op.tableId === id(2)) op.fieldIds.push(id(40));
  }
  const fn = await fixture(nDef);
  await fn.host.action(
    call(fn.revision, id(6), { values: { [id(4)]: "Shadow", [id(40)]: ["A"] } }, "row-n"),
  );
  await expect(
    fn.prepare({
      kind: "changeField",
      tableId: id(2),
      fieldId: id(40),
      type: "multi-select",
      required: false,
      options: ["B"],
    }),
  ).rejects.toThrow(/Cannot remove options from N: 1 record uses a removed option/);
});
