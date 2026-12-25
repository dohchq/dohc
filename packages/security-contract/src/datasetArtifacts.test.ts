import { describe, expect, it } from "vitest";
import {
  describeDatasetFiles,
  describeDatasetRevision,
  operationSourceToApprove,
  verifyDatasetArtifacts,
} from "./datasetArtifacts";
import type { DatasetDefinition } from "./dataset";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
function fixture() {
  const definition: DatasetDefinition = {
    formatVersion: 1,
    datasetId: id(1),
    name: "Inventory",
    schemaPath: "inventory/schema.sql",
    operationsPath: "inventory/operations.js",
    tables: [
      {
        tableId: id(2),
        name: "Items",
        sqlName: "items",
        primaryKey: "id",
        fields: [
          {
            fieldId: id(3),
            name: "ID",
            sqlColumn: "id",
            type: "text",
            required: true,
            unique: true,
          },
        ],
      },
    ],
    operations: [
      {
        operationId: id(4),
        name: "list",
        label: "List",
        tableId: id(2),
        kind: "read",
        access: "owner",
        readOnly: true,
        fieldIds: [id(3)],
      },
    ],
  };
  const schemaSql = "CREATE TABLE items(id TEXT PRIMARY KEY NOT NULL);";
  const operationSource =
    "globalThis.operations={list(ctx){return ctx.db.query('SELECT id FROM items');}}";
  return { definition, schemaSql, operationSource, revision: 1 };
}

describe("dataset revision artifact identity", () => {
  it("binds source and schema bytes even when their workspace paths stay the same", () => {
    const input = fixture(),
      revision = describeDatasetRevision(input);
    expect(verifyDatasetArtifacts({ ...input, revision })).toEqual(revision);
    expect(() =>
      verifyDatasetArtifacts({
        ...input,
        revision,
        operationSource: input.operationSource + "\n// changed",
      }),
    ).toThrow(/do not match/);
    expect(() =>
      verifyDatasetArtifacts({
        ...input,
        revision,
        schemaSql: input.schemaSql + "\nCREATE INDEX item_id ON items(id);",
      }),
    ).toThrow(/do not match/);
  });

  it("binds policy metadata and revision independently of artifact bytes", () => {
    const input = fixture(),
      revision = describeDatasetRevision(input);
    revision.definition.operations[0].access = "link";
    expect(() => verifyDatasetArtifacts({ ...input, revision })).toThrow(/do not match/);
    const original = describeDatasetRevision(fixture());
    expect(() =>
      verifyDatasetArtifacts({ ...input, revision: { ...original, revision: 2 } }),
    ).toThrow(/do not match/);
  });

  it("returns detached metadata and does not mistake a digest for approval", () => {
    const input = fixture(),
      revision = describeDatasetRevision(input);
    input.definition.operations[0].access = "link";
    expect(revision.definition.operations[0].access).toBe("owner");
    expect(revision).not.toHaveProperty("approved");
    expect(() =>
      describeDatasetRevision({ ...fixture(), operationSource: "x".repeat(256 * 1024 + 1) }),
    ).toThrow(/artifact/);
  });
});

describe("a Collection's files and the rules approved before", () => {
  const files = () => {
    const { definition, operationSource } = fixture();
    definition.operations.push({ ...definition.operations[0]!, operationId: id(5), name: "all" });
    const schemaSql = `CREATE TABLE items(id TEXT PRIMARY KEY NOT NULL, "_record_version" INTEGER NOT NULL DEFAULT 1);`;
    return { definition, schemaSql, operationSource };
  };

  it("keeps the approved source until the files change the rules", () => {
    // Approved before dohc wrote what a source leaves out.
    const approved = describeDatasetRevision({ ...files(), revision: 1 });
    const { definition, schemaSql, operationSource } = files();
    expect(operationSourceToApprove(files(), approved)).toBe(operationSource);
    definition.name = "Stock";
    expect(operationSourceToApprove({ ...files(), definition }, approved)).toBe(operationSource);
    const completed = operationSourceToApprove(files(), null);
    expect(completed).toContain("// dohc wrote this part");
    const edited = { ...files(), schemaSql: `${schemaSql}\n` };
    expect(operationSourceToApprove(edited, approved)).toBe(completed);

    for (const source of [operationSource, completed]) {
      const revision = describeDatasetRevision({
        ...files(),
        revision: 3,
        operationSource: source,
      });
      expect(describeDatasetFiles({ ...files(), revision: 3 }, revision.revisionSha256)).toEqual({
        revision,
        operationSource: source,
      });
    }
    expect(describeDatasetFiles({ ...files(), revision: 3 }, undefined).operationSource).toBe(
      completed,
    );
  });

  it("refuses a new operation nobody wrote, not one the approved rules already had", () => {
    const { schemaSql } = fixture();
    const message =
      'inventory/operations.js has no code for all. Write it, or add this column to items in inventory/schema.sql and dohc writes it: "_record_version" INTEGER NOT NULL DEFAULT 1.';
    const approved = describeDatasetRevision(fixture());
    expect(() => operationSourceToApprove({ ...files(), schemaSql }, null)).toThrow(message);
    expect(() => operationSourceToApprove({ ...files(), schemaSql }, approved)).toThrow(message);
    const before = describeDatasetRevision({ ...files(), schemaSql, revision: 1 });
    const edited = { ...files(), schemaSql, operationSource: `${files().operationSource}\n` };
    expect(operationSourceToApprove(edited, before)).toBe(edited.operationSource);
  });
});
