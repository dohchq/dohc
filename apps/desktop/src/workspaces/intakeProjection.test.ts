import { createHash, randomUUID } from "node:crypto";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import {
  describeDatasetRevision,
  verifyDatasetArtifacts,
} from "@dohc/security-contract/dataset-artifacts";
import { compileClosedApp } from "./closedAppCompiler";
import { hasGeneratedDatasetSources } from "./datasetFieldMigration";
import { generateDatasetFormSources } from "./datasetFormGenerator";
import { generateDatasetSources } from "./datasetGenerator";
import {
  INTAKE_APP_ROOT,
  INTAKE_DELETE_OPERATION,
  INTAKE_READ_OPERATION,
  prepareIntake,
} from "./intakeProjection";
import type { LocalDatasetHost } from "./localDatasetHost";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [NAME, REQUEST, PRIORITY, NOTE, CREATE, LIST] = [4, 5, 6, 7, 8, 9].map(id) as [
  string,
  string,
  string,
  string,
  string,
  string,
];
const definition: DatasetDefinition = {
  formatVersion: 1,
  datasetId: id(1),
  name: "Requests",
  schemaPath: "clients/acme/requests/schema.sql",
  operationsPath: "clients/acme/requests/operations.js",
  tables: [
    {
      tableId: id(2),
      name: "Private customer segment",
      sqlName: "requests",
      primaryKey: "id",
      fields: [
        { fieldId: id(3), name: "ID", sqlColumn: "id", type: "text", required: true, unique: true },
        {
          fieldId: NAME,
          name: "Name",
          sqlColumn: "name",
          type: "text",
          required: true,
          unique: false,
        },
        {
          fieldId: REQUEST,
          name: "Request",
          sqlColumn: "request",
          type: "text",
          required: true,
          unique: false,
        },
        {
          fieldId: PRIORITY,
          name: "Priority",
          sqlColumn: "priority",
          type: "select",
          required: false,
          unique: false,
          options: ["Low", "High"],
        },
        {
          fieldId: NOTE,
          name: "Private note",
          sqlColumn: "note",
          type: "text",
          required: false,
          unique: false,
        },
      ],
    },
  ],
  operations: [
    {
      operationId: CREATE,
      name: "submit_request",
      label: "Send request",
      tableId: id(2),
      kind: "create",
      access: "link",
      readOnly: false,
      fieldIds: [NAME, REQUEST, PRIORITY],
    },
    {
      operationId: LIST,
      name: "list",
      label: "List",
      tableId: id(2),
      kind: "read",
      access: "owner",
      readOnly: true,
      fieldIds: [id(3), NAME, REQUEST, PRIORITY, NOTE],
    },
  ],
};
/** The parts of the generated app.publish.json the refusals change. */
interface FormManifest {
  inputs: string[];
  signIn?: boolean;
  dataset: { operationIds: string[]; createFields: Array<{ fieldIds: string[] }> };
}
const appRoot = "clients/acme/intake-form";
const manifestPath = `${appRoot}/app.publish.json`;

/** A home with an approved Requests list and the form dohc generates for its Name and Request. */
function fixture(source = definition) {
  const compile = vi.fn(compileClosedApp);
  const local = generateDatasetSources(source);
  const sources = new Map(Object.entries(local.files));
  const schemaSql = local.files[local.definition.schemaPath]!;
  const operationSource = local.files[local.definition.operationsPath]!;
  const revision = describeDatasetRevision({
    definition: local.definition,
    revision: 1,
    schemaSql,
    operationSource,
  });
  const form = generateDatasetFormSources({
    approvedRevision: revision,
    datasetPath: "clients/acme/requests/dataset.json",
    tableId: id(2),
    createOperationId: CREATE,
    appRoot,
    fieldIds: [NAME, REQUEST],
  });
  for (const [path, text] of Object.entries(form.files)) sources.set(`${appRoot}/${path}`, text);
  const state = { artifacts: { revision, schemaSql, operationSource, active: true } };
  const workspaceId = randomUUID();
  // The local host's cursor and checkpoint play no part in preparation.
  const host = { approvedArtifacts: () => state.artifacts } as unknown as Pick<
    LocalDatasetHost,
    "approvedArtifacts"
  >;
  return {
    sources,
    compile,
    revision,
    state,
    editManifest(edit: (manifest: FormManifest) => void) {
      const manifest = JSON.parse(sources.get(manifestPath)!) as FormManifest;
      edit(manifest);
      sources.set(manifestPath, JSON.stringify(manifest));
    },
    prepare: (deploymentId: string) =>
      prepareIntake(
        { workspaceId, appRoot, deploymentId },
        {
          deferredWrites: [],
          adapter: sourceCaptureAdapter(sources, { workspaceId }),
          signal: new AbortController().signal,
          assertCurrent() {},
          compile,
          host,
        },
      ),
  };
}

type Operation = (ctx: unknown, input: unknown) => unknown;
/** Runs the projection's generated operations against a recording database. */
function run(source: string, kind: "owner" | "link", rows: unknown[] = []) {
  const context: { operations?: Record<string, Operation> } = {};
  runInNewContext(source, context);
  const executed: Array<[string, unknown[]]> = [];
  const ctx = {
    caller: { kind },
    requestId: "entry-1",
    db: {
      query: () => rows,
      execute: (sql: string, params: unknown[]) => void executed.push([sql, [...params]]),
    },
    refuse(code: string) {
      throw new Error(code);
    },
    files: { attach() {} },
  };
  const call = (name: string, input: unknown) =>
    JSON.parse(JSON.stringify(context.operations![name]!(ctx, input)));
  return { call, executed };
}

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const digest = (domain: string, value: unknown) => sha(JSON.stringify([domain, value]));

describe("preparing a form to take entries from a link", () => {
  it("publishes a generated Name and Request form as its own list, with nothing else from the home", async () => {
    const f = fixture();
    const deploymentId = randomUUID();
    const prepared = await f.prepare(deploymentId);
    expect(f.compile).toHaveBeenCalledTimes(1);
    expect(Object.keys(prepared).sort()).toEqual([
      "action",
      "candidate",
      "deleteId",
      "fields",
      "files",
      "listName",
      "local",
      "projection",
      "readId",
    ]);
    const { candidate, projection } = prepared;
    expect(candidate).toMatchObject({
      versionId: "main",
      appRoot: INTAKE_APP_ROOT,
      entryPath: "app/frontend.js",
      packageMap: {},
    });
    for (const power of ["external", "workSummary", "agent", "signIn"])
      expect(candidate).not.toHaveProperty(power);
    expect(candidate.inputs.map((file) => file.path)).toEqual([
      "app/frontend.css",
      "app/frontend.js",
    ]);
    expect(candidate.capabilities).toEqual([
      {
        kind: "dataset",
        datasetId: deploymentId,
        revision: 1,
        revisionSha256: projection.revision.revisionSha256,
        operationIds: [CREATE],
        createFields: [{ operationId: CREATE, fieldIds: [NAME, REQUEST] }],
        name: "Requests",
        operations: [
          { operationId: CREATE, name: "submit_request", access: "link", readOnly: false },
        ],
      },
    ]);
    expect(prepared).toMatchObject({
      local: {
        kind: "dataset",
        datasetId: definition.datasetId,
        revision: 1,
        revisionSha256: f.revision.revisionSha256,
        operationIds: [CREATE],
        createFields: [{ operationId: CREATE, fieldIds: [NAME, REQUEST] }],
      },
      listName: "Requests",
      fields: [
        { fieldId: NAME, name: "Name", required: true },
        { fieldId: REQUEST, name: "Request", required: true },
      ],
      action: "Send request",
    });
    expect(Object.keys(prepared.local).sort()).toEqual([
      "createFields",
      "datasetId",
      "kind",
      "operationIds",
      "revision",
      "revisionSha256",
    ]);

    // What the relay receives names no local folder, list, rule, field or file.
    const bundle = prepared.files.map((file) => new TextDecoder().decode(file.bytes)).join("\n");
    const sent = JSON.stringify({ candidate, projection }) + bundle;
    for (const local of [
      "clients/acme",
      "intake-form",
      "requests",
      "app.publish.json",
      "Private note",
      "Private customer segment",
      "Priority",
      ...[id(1), id(2), id(3), PRIORITY, NOTE, LIST],
    ])
      expect(sent).not.toContain(local);

    // The relay recomputes the build identity from the candidate alone.
    const sourceDigest = digest("dohc-app-source-v2", {
      entry: candidate.entryPath,
      files: candidate.inputs,
      packages: Object.entries(candidate.packageMap),
    });
    const dependencyLockDigest = digest(
      "dohc-app-dependencies-v1",
      candidate.inputs.filter((file) => candidate.dependencies.includes(file.path)),
    );
    const bundleDigest = digest("dohc-app-bundle-v1", candidate.files);
    expect(candidate).toMatchObject({ sourceDigest, dependencyLockDigest, bundleDigest });
    expect(candidate.buildDigest).toBe(
      digest("dohc-app-build-v1", {
        sourceDigest,
        dependencyLockDigest,
        compiler: candidate.compilerIdentity,
        bundleDigest,
      }),
    );
    expect(
      prepared.files.map((file) => createHash("sha256").update(file.bytes).digest("hex")),
    ).toEqual(candidate.files.map((file) => file.sha256));

    // A new generated list: its own record ID, the form's fields under their local IDs, and owner-only read and delete.
    expect(verifyDatasetArtifacts(projection)).toEqual(projection.revision);
    expect(hasGeneratedDatasetSources(projection.revision, projection.schemaSql)).toBe(true);
    const projected = projection.revision.definition;
    expect(projected.datasetId).toBe(deploymentId);
    const [key, ...fields] = projected.tables[0]!.fields;
    expect(key).toMatchObject({
      type: "text",
      generated: "record-id",
      required: true,
      unique: true,
    });
    expect(
      fields.map((field) => [field.fieldId, field.type, "required" in field && field.required]),
    ).toEqual([
      [NAME, "text", true],
      [REQUEST, "text", true],
    ]);
    expect(
      projected.operations.map(({ operationId, name, kind, access, fieldIds }) => ({
        operationId,
        name,
        kind,
        access,
        fieldIds,
      })),
    ).toEqual([
      {
        operationId: CREATE,
        name: "submit_request",
        kind: "create",
        access: "link",
        fieldIds: [NAME, REQUEST],
      },
      {
        operationId: prepared.readId,
        name: INTAKE_READ_OPERATION,
        kind: "read",
        access: "owner",
        fieldIds: [NAME, REQUEST],
      },
      {
        operationId: prepared.deleteId,
        name: INTAKE_DELETE_OPERATION,
        kind: "delete",
        access: "owner",
        fieldIds: [],
      },
    ]);

    // Preparing the same source for the same deployment gives the same app and list. Another deployment gets its own list.
    expect(await f.prepare(deploymentId)).toEqual(prepared);
    const other = await f.prepare(randomUUID());
    expect(other.candidate.buildDigest).toBe(candidate.buildDigest);
    expect(other.readId).not.toBe(prepared.readId);
    expect(other.projection.revision.definition.tables[0]!.tableId).not.toBe(
      projected.tables[0]!.tableId,
    );
  });

  it("lets a visitor only add an entry, and lets the owner read its values and remove it", async () => {
    const { projection, readId, deleteId } = await fixture().prepare(randomUUID());
    const source = projection.operationSource;
    const visitor = run(source, "link");
    expect(
      visitor.call("submit_request", { values: { [NAME]: "Ada", [REQUEST]: "Fix the gate" } }),
    ).toEqual({
      id: "entry-1",
      version: 1,
    });
    expect(visitor.executed).toEqual([
      [expect.stringContaining('INSERT INTO "entries"'), ["Ada", "Fix the gate", "entry-1"]],
    ]);
    expect(() =>
      visitor.call("submit_request", {
        values: { [NAME]: "Ada", [REQUEST]: "x", [PRIORITY]: "High" },
      }),
    ).toThrow("invalid_input");
    expect(() => visitor.call(INTAKE_READ_OPERATION, { limit: 1 })).toThrow("forbidden");
    expect(() =>
      visitor.call(INTAKE_DELETE_OPERATION, { id: "entry-1", expectedVersion: 1 }),
    ).toThrow("forbidden");

    const stored = [{ id: "entry-1", _record_version: 1, f1: "Ada", f2: "Fix the gate" }];
    const owner = run(source, "owner", stored);
    expect(owner.call(INTAKE_READ_OPERATION, { limit: 1 })).toEqual({
      rows: [{ id: "entry-1", version: 1, values: { [NAME]: "Ada", [REQUEST]: "Fix the gate" } }],
      nextCursor: null,
    });
    expect(owner.call(INTAKE_DELETE_OPERATION, { id: "entry-1", expectedVersion: 1 })).toEqual({
      id: "entry-1",
      version: 1,
      deleted: true,
    });
    expect(owner.executed).toEqual([
      [expect.stringContaining('DELETE FROM "entries"'), ["entry-1", 1]],
    ]);
    expect([readId, deleteId]).toEqual(
      projection.revision.definition.operations.slice(1).map((operation) => operation.operationId),
    );
  });

  it("accepts a public text field called ID without sending the local key name", async () => {
    const source = structuredClone(definition);
    const fields = source.tables[0]!.fields;
    fields[0]!.name = "Private record key";
    fields[1]!.name = "ID";
    const { projection } = await fixture(source).prepare(randomUUID());
    expect(projection.revision.definition.tables[0]!.fields[1]!.name).toBe("ID");
    expect(JSON.stringify(projection)).not.toContain("Private record key");
  });
  it("refuses a hidden default that would prevent a second entry", async () => {
    const source = structuredClone(definition);
    Object.assign(source.tables[0]!.fields[4]!, { unique: true, default: "unassigned" });
    await expect(fixture(source).prepare(randomUUID())).rejects.toThrow(/Private note.*unique/);
  });
  it.each<[string, (f: ReturnType<typeof fixture>) => void, RegExp]>([
    [
      "a likely secret token",
      (f) =>
        f.sources.set(
          `${appRoot}/frontend.js`,
          `${f.sources.get(`${appRoot}/frontend.js`)}\n// ghp_${"a".repeat(30)}\n`,
        ),
      /clients\/acme\/intake-form\/frontend\.js has a GitHub token/,
    ],
    [
      "another action",
      (f) => f.editManifest((manifest) => manifest.dataset.operationIds.push(LIST)),
      /only add records to one list/,
    ],
    ["sign-in", (f) => f.editManifest((manifest) => (manifest.signIn = true)), /one list/],
    [
      "a field other than text",
      (f) =>
        f.editManifest((manifest) => manifest.dataset.createFields[0]!.fieldIds.push(PRIORITY)),
      /Priority can't be filled from a link/,
    ],
    [
      "a required field left out",
      (f) => f.editManifest((manifest) => (manifest.dataset.createFields[0]!.fieldIds = [NAME])),
      /Add Request to the form/,
    ],
    [
      "an input outside the app",
      (f) => {
        f.sources.set("clients/acme/shared.js", "export const shared = 1;");
        f.editManifest((manifest) => manifest.inputs.push("../shared.js"));
      },
      /clients\/acme\/shared\.js is outside clients\/acme\/intake-form/,
    ],
    [
      "custom list rules",
      (f) => {
        const operationSource = `${f.state.artifacts.operationSource}\n// custom`;
        const revision = describeDatasetRevision({
          definition: f.revision.definition,
          revision: 1,
          schemaSql: f.state.artifacts.schemaSql,
          operationSource,
        });
        f.state.artifacts = { ...f.state.artifacts, revision, operationSource };
      },
      /custom rules/,
    ],
    [
      "rules that don't match their revision",
      (f) => (f.state.artifacts = { ...f.state.artifacts, schemaSql: "CREATE TABLE x(id TEXT);" }),
      /do not match/,
    ],
    [
      "an archived list",
      (f) => (f.state.artifacts = { ...f.state.artifacts, active: false }),
      /archived/,
    ],
  ])("refuses %s", async (_label, change, reason) => {
    const f = fixture();
    change(f);
    await expect(f.prepare(randomUUID())).rejects.toThrow(reason);
  });

  it.each(["not-an-id", id(1), "00000000-0000-5000-8000-000000000001"])(
    "refuses deployment ID %s, which isn't new and random",
    async (deploymentId) => {
      await expect(fixture().prepare(deploymentId)).rejects.toThrow(/new random ID/);
    },
  );
});
