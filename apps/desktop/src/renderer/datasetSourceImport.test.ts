import { describe, expect, it } from "vitest";
import { collectionRecordsToCsv, databasePageToCsv } from "./datasetSourceImport";
import { previewDatasetCsv } from "./datasetCsv";
import type { CollectionSchema } from "@dohc/workspace-contracts/collection";

const schema: CollectionSchema = {
  name: "People",
  description: null,
  fields: [
    { name: "Name", type: "text" },
    { name: "Amount", type: "number" },
  ],
  views: [],
};
const operation = {
  operationId: "op",
  name: "create",
  label: "Create",
  tableId: "table",
  kind: "create" as const,
  access: "owner" as const,
  readOnly: false,
  fieldIds: ["name", "amount"],
};
const fields = [
  { fieldId: "name", name: "Name", type: "text" as const, required: true, unique: false },
  { fieldId: "amount", name: "Amount", type: "number" as const, required: false, unique: false },
];

describe("dataset source imports", () => {
  it("keeps source null and empty text distinct from defaults", () => {
    const table = databasePageToCsv({
      name: "people",
      columns: [{ name: "Name" }, { name: "Amount" }],
      rows: [{ Name: "", Amount: null }],
      nextOffset: null,
    });
    const preview = previewDatasetCsv(
      table,
      [
        { ...fields[0]!, default: "Unknown" },
        { ...fields[1]!, default: 5 },
      ],
      operation,
      ["name", "amount"],
    );
    expect(preview.rows[0]).toMatchObject({ values: { name: "", amount: null }, errors: [] });
    const wrongType = databasePageToCsv({
      name: "people",
      columns: [{ name: "Name" }, { name: "Amount" }],
      rows: [{ Name: "Ada", Amount: "" }],
      nextOffset: null,
    });
    expect(
      previewDatasetCsv(wrongType, [fields[0]!, { ...fields[1]!, default: 5 }], operation, [
        "name",
        "amount",
      ]).rows[0]?.errors,
    ).toContain("Empty source text is not a number value for Amount.");
  });

  it("refuses document relations and flagged properties without silently changing their meaning", () => {
    const table = collectionRecordsToCsv(
      {
        ...schema,
        fields: [
          ...schema.fields,
          { name: "Friend", type: "relation", collection: "People", many: false },
        ],
      },
      [
        {
          id: "1",
          path: "1.md",
          conflicted: false,
          values: [
            { field: "Name", value: "Ada", validation: { status: "valid" }, resolvedRelations: [] },
            {
              field: "Amount",
              value: "bad",
              validation: {
                status: "flagged",
                reason: { code: "expected-number", path: "Amount" },
              },
              resolvedRelations: [],
            },
            {
              field: "Friend",
              value: "document-id",
              validation: { status: "valid" },
              resolvedRelations: [],
            },
          ],
        },
      ],
    );
    expect(table.cellErrors?.[0]?.[1]).toContain("Fix Amount");
    expect(table.cellErrors?.[0]?.[2]).toContain("new target record IDs");
    expect(
      previewDatasetCsv(table, fields, operation, ["name", null, null]).rows[0]?.values,
    ).toEqual({ name: "Ada" });
  });

  it("rejects wide, large, and truncated sources before producing an import plan", () => {
    const base = {
      name: "people",
      columns: [{ name: "Name" }],
      rows: [{ Name: { preview: "x".repeat(4096) + "…" } }],
      nextOffset: null,
    };
    expect(databasePageToCsv(base).cellErrors?.[0]?.[0]).toContain("lossless export");
    expect(
      databasePageToCsv({ ...base, rows: [{ Name: "<blob 1 bytes>" }] }).cellErrors?.[0]?.[0],
    ).toBe("");
    expect(() =>
      databasePageToCsv({
        ...base,
        columns: Array.from({ length: 129 }, (_, index) => ({ name: String(index) })),
      }),
    ).toThrow("128 fields");
    expect(() =>
      databasePageToCsv({ ...base, rows: Array.from({ length: 10001 }, () => ({ Name: "Ada" })) }),
    ).toThrow("10,000 rows");
    expect(() =>
      databasePageToCsv({
        ...base,
        rows: Array.from({ length: 400 }, () => ({ Name: "界".repeat(4096) })),
      }),
    ).toThrow("4 MB");
  });
});
