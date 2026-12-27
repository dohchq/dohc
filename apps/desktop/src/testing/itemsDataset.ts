import type { DatasetDefinition } from "@dohc/security-contract/dataset";

export const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export function itemsDefinition({
  operationsPath,
  access,
  listLabel = "List items",
  addLabel = "Add item",
}: {
  operationsPath: string;
  access: "owner" | "link";
  listLabel?: string;
  addLabel?: string;
}): DatasetDefinition {
  return {
    formatVersion: 1,
    datasetId: id(1),
    name: "Items",
    schemaPath: "items/schema.sql",
    operationsPath,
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
        label: listLabel,
        tableId: id(2),
        kind: "read",
        access,
        readOnly: true,
        fieldIds: [id(3), id(4)],
      },
      {
        operationId: id(6),
        name: "add",
        label: addLabel,
        tableId: id(2),
        kind: "create",
        access,
        readOnly: false,
        fieldIds: [id(4)],
      },
    ],
  };
}
