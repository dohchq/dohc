import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import {
  dohcDatasetOperations,
  generateDatasetOperations,
} from "@dohc/security-contract/dataset-operations";
import { datasetColumnFields, type DatasetDefinition } from "@dohc/security-contract/dataset";
import { generateDatasetFormSources, type DatasetFormInput } from "./datasetFormGenerator";
import { compileClosedApp } from "./closedAppCompiler";
import { parseAppPublicationDeclaration } from "./ownerAppPublication";
import { parseDohcSiteConfig } from "@dohc/workspace-core";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const definition: DatasetDefinition = {
  formatVersion: 1,
  datasetId: id(1),
  name: "Registrations",
  schemaPath: "private/schema.sql",
  operationsPath: "private/operations.js",
  tables: [
    {
      tableId: id(2),
      name: "Responses",
      sqlName: "responses",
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
        {
          fieldId: id(5),
          name: "Receipt",
          sqlColumn: "receipt",
          type: "attachment",
          required: false,
          unique: false,
        },
        {
          fieldId: id(6),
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
      operationId: id(7),
      name: "register",
      label: "Register",
      tableId: id(2),
      kind: "create",
      access: "link",
      readOnly: false,
      fieldIds: [id(4), id(5)],
    },
  ],
};
const approvedRevision = describeDatasetRevision({
  definition,
  revision: 1,
  schemaSql: "PRIVATE_SQL",
  operationSource: "PRIVATE_RULES",
});
const generate = (input: Partial<DatasetFormInput> = {}) =>
  generateDatasetFormSources({
    datasetPath: "data/dataset.json",
    approvedRevision,
    tableId: id(2),
    createOperationId: id(7),
    appRoot: "apps/register",
    fieldIds: [id(4), id(5)],
    ...input,
  });

describe("dataset form generation", () => {
  it("emits a deterministic frontend-only binding and compiles without private sources", async () => {
    const { files } = generate();
    expect(generate().files).toEqual(files);
    expect(Object.keys(files).sort()).toEqual([
      "app.publish.json",
      "dohc.json",
      "frontend.css",
      "frontend.js",
    ]);
    const manifest = JSON.parse(files["app.publish.json"]!);
    expect(manifest.version).toBe(1);
    expect(JSON.parse(files["dohc.json"]!)).toMatchObject({ version: 1, type: "app" });
    expect(parseDohcSiteConfig(files["dohc.json"]!).diagnostics).toEqual([]);
    expect(
      parseAppPublicationDeclaration(
        new TextEncoder().encode(files["app.publish.json"]!),
        "apps/register",
      ).entryPath,
    ).toBe("apps/register/frontend.js");
    expect(manifest.dataset).toEqual({
      kind: "dataset",
      datasetPath: "data/dataset.json",
      operationIds: [id(7)],
      createFields: [{ operationId: id(7), fieldIds: [id(4), id(5)] }],
    });
    expect(manifest.inputs).toEqual(["frontend.js", "frontend.css"]);
    const built = await compileClosedApp({
      entryPath: manifest.entryPath,
      packageMap: {},
      inputs: manifest.inputs.map((path: string) => {
        const bytes = new TextEncoder().encode(files[path]!);
        return {
          path,
          bytes,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          byteLength: bytes.byteLength,
        };
      }),
      bounds: { maxInputFiles: 10, maxInputBytes: 100000, maxOutputBytes: 100000 },
    });
    const source = built.files.map((file) => new TextDecoder().decode(file.bytes)).join("\n");
    expect(source).not.toMatch(
      /PRIVATE_SQL|PRIVATE_RULES|Private note|private\/schema|private\/operations/,
    );
    expect(built.files.map((file) => file.path).sort()).toEqual(["bundle.css", "bundle.js"]);
  });

  it.each([[], [id(6)]].map((fieldIds) => ({ fieldIds })))(
    "rejects empty or unauthorized fields $fieldIds",
    ({ fieldIds }) => {
      expect(() => generate({ fieldIds })).toThrow();
    },
  );

  it("rejects nonpublic create actions and relations without explicit public choices", () => {
    const privateRevision = structuredClone(approvedRevision);
    privateRevision.definition.operations[0]!.access = "owner";
    expect(() => generate({ approvedRevision: privateRevision })).toThrow(/public create/);
    // A form's visitors don't sign in, so a create keeping each person's records refuses them.
    const perPerson = structuredClone(approvedRevision);
    perPerson.definition.operations[0]!.rowStamp = { fieldId: id(6), value: "caller.id" };
    expect(() => generate({ approvedRevision: perPerson })).toThrow(/don't sign in/);
    perPerson.definition.operations[0]!.rowStamp = { fieldId: id(6), value: "caller.grantId" };
    expect(generate({ approvedRevision: perPerson }).files["app.publish.json"]).toBeDefined();
    const related = structuredClone(approvedRevision);
    related.definition.tables[0]!.fields[1] = {
      ...datasetColumnFields(related.definition.tables[0]!)[1]!,
      type: "relation",
      relation: { datasetId: id(1), tableId: id(2), fieldId: id(3), many: false },
    };
    expect(() => generate({ approvedRevision: related })).toThrow(/public read/);
  });

  it("binds explicitly chosen public relation operations without embedding private data or source", () => {
    const value = structuredClone(approvedRevision);
    value.definition.tables[0]!.fields[1] = {
      ...datasetColumnFields(value.definition.tables[0]!)[1]!,
      type: "relation",
      relation: { datasetId: id(1), tableId: id(2), fieldId: id(3), many: false },
    };
    value.definition.operations.push({
      operationId: id(8),
      name: "choices",
      label: "Public choices",
      tableId: id(2),
      kind: "read",
      access: "link",
      readOnly: true,
      fieldIds: [id(3)],
    });
    const relationChoices = [{ fieldId: id(4), operationId: id(8), labelFieldId: id(3) }];
    const files = generate({ approvedRevision: value, relationChoices }).files;
    expect(JSON.parse(files["app.publish.json"]!).dataset.operationIds).toEqual([id(7), id(8)]);
    expect(files["frontend.js"]).toContain('"operation":"choices"');
    expect(files["frontend.js"]).not.toMatch(/PRIVATE_SQL|PRIVATE_RULES|Private note/);
    value.definition.operations[1]!.rowFilter = { fieldId: id(6), equals: "caller.id" };
    expect(() => generate({ approvedRevision: value, relationChoices })).toThrow(/public read/);
    delete value.definition.operations[1]!.rowFilter;
    for (const access of ["owner", "helper"] as const) {
      value.definition.operations[1]!.access = access;
      expect(() => generate({ approvedRevision: value, relationChoices })).toThrow(/public read/);
    }
    value.definition.operations[1]!.access = "link";
    value.definition.operations[1]!.fieldIds.push(id(6));
    expect(() => generate({ approvedRevision: value, relationChoices })).toThrow(/key and label/);

    const label = datasetColumnFields(value.definition.tables[0]!)[3]!;
    label.type = "number";
    const numeric = {
      approvedRevision: value,
      relationChoices: [{ ...relationChoices[0]!, labelFieldId: label.fieldId }],
    };
    const generatedOperations = dohcDatasetOperations({
      definition: value.definition,
      schemaSql: "PRIVATE_SQL",
      operationSource: generateDatasetOperations(value.definition),
    });
    expect(generate({ ...numeric, generatedOperations }).files["frontend.js"]).toContain(
      '"numericLabelFilter":true',
    );
    const customRead = generate({ ...numeric, generatedOperations: new Set(["register"]) });
    expect(customRead.files["frontend.js"]).not.toContain('"numericLabelFilter":true');
  });
});
