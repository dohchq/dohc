import type { DatasetDefinition } from "@dohc/security-contract/dataset";

export const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const schemaSql = "CREATE TABLE people(id TEXT PRIMARY KEY NOT NULL,name TEXT NOT NULL);";
export const operationSource = `globalThis.operations={
  submit(ctx,input){ctx.db.execute('INSERT INTO people VALUES(?,?)',[ctx.requestId,input.name]);return {accepted:true};},
  read(ctx){return ctx.db.query('SELECT * FROM people ORDER BY id');},
  edit(ctx,input){ctx.db.execute('UPDATE people SET name=? WHERE id=?',[input.name,input.id]);return true;}
};`;
export function registrationDataset({
  submitAccess = "link",
  runButton = false,
}: {
  submitAccess?: "link" | "helper";
  runButton?: boolean;
} = {}): DatasetDefinition {
  return {
    formatVersion: 1,
    datasetId: id(1),
    name: "Registrations",
    schemaPath: "registrations/schema.sql",
    operationsPath: "registrations/operations.js",
    tables: [
      {
        tableId: id(2),
        name: "People",
        sqlName: "people",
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
          ...(runButton ? [{ fieldId: id(8), name: "Run", type: "button" as const }] : []),
        ],
      },
    ],
    operations: [
      {
        operationId: id(5),
        name: "submit",
        label: "Submit",
        tableId: id(2),
        kind: "create",
        access: submitAccess,
        readOnly: false,
        fieldIds: [id(4)],
      },
      {
        operationId: id(6),
        name: "read",
        label: "Read",
        tableId: id(2),
        kind: "read",
        access: "helper",
        readOnly: true,
        fieldIds: [id(3), id(4)],
      },
      {
        operationId: id(7),
        name: "edit",
        label: "Edit",
        tableId: id(2),
        kind: "edit",
        access: "helper",
        readOnly: false,
        fieldIds: [id(4)],
      },
    ],
  };
}
