import type { DatasetDescription } from "@dohc/security-contract/dataset";
export const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const operation = (n: number, kind: "read" | "edit") => ({
  operationId: id(n),
  tableId: id(2),
  name: kind,
  label: kind,
  kind,
  access: "owner" as const,
  readOnly: kind === "read",
  fieldIds: [id(3)],
});
export const stockList = (table: string): DatasetDescription => ({
  datasetId: id(1),
  name: "Stock",
  revision: 1,
  revisionSha256: "a".repeat(64),
  tables: [
    {
      tableId: id(2),
      name: table,
      fields: [{ fieldId: id(3), name: "Name", type: "text", required: true, unique: false }],
    },
  ],
  operations: [operation(4, "read"), operation(5, "edit")],
});
