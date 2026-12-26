import type { DatasetDefinition, DatasetField } from "@dohc/security-contract/dataset";

export const id = (number: number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
export const TABLE = id(2),
  STATUS = id(4);

export function budget(...extraFields: DatasetField[]): Omit<DatasetDefinition, "operations"> {
  return {
    formatVersion: 1,
    datasetId: id(1),
    name: "Budget",
    schemaPath: "Budget/schema.sql",
    operationsPath: "Budget/operations.js",
    tables: [
      {
        tableId: TABLE,
        name: "Invoices",
        sqlName: "invoices",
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
            fieldId: STATUS,
            name: "Status",
            sqlColumn: "status",
            type: "text",
            required: true,
            unique: false,
          },
          ...extraFields,
        ],
      },
    ],
  };
}
