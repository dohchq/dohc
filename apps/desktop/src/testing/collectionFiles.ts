import type { DatasetDefinition, DatasetRevision } from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import type { KeptCollection } from "../workspaces/copyWorkspaceCollections";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export const kept = (
  revision: KeptCollection["revision"],
  over: Partial<KeptCollection> = {},
): KeptCollection => ({
  revision,
  savedAtMs: 1,
  archived: false,
  unsent: 0,
  records: async () => ({ bytes: new Uint8Array(), savedAtMs: 1 }),
  ...over,
});

/** A Collection's three files in `folder`, with one text field, and the rules they make at `revision`. */
export function collectionFiles(
  folder: string,
  number: number,
  { revision = 1, extraField = false }: { revision?: number; extraField?: boolean } = {},
): {
  files: Record<string, string>;
  revision: DatasetRevision;
  operations: { list: string; add: string };
  schemaSql: string;
  operationSource: string;
} {
  const at = (n: number) => id(number * 100 + n);
  const definition: DatasetDefinition = {
    formatVersion: 1,
    datasetId: at(1),
    name: folder,
    schemaPath: `${folder}/schema.sql`,
    operationsPath: `${folder}/operations.js`,
    tables: [
      {
        tableId: at(2),
        name: folder,
        sqlName: "items",
        primaryKey: "id",
        fields: [
          {
            fieldId: at(3),
            name: "ID",
            sqlColumn: "id",
            type: "number",
            required: true,
            unique: true,
          },
          {
            fieldId: at(4),
            name: "Name",
            sqlColumn: "name",
            type: "text",
            required: true,
            unique: false,
          },
          ...(extraField
            ? [
                {
                  fieldId: at(7),
                  name: "Note",
                  sqlColumn: "note",
                  type: "text" as const,
                  required: false,
                  unique: false,
                },
              ]
            : []),
        ],
      },
    ],
    operations: [
      {
        operationId: at(5),
        name: "list",
        label: "List",
        kind: "read",
        tableId: at(2),
        access: "owner",
        readOnly: true,
        fieldIds: [at(4)],
      },
      {
        operationId: at(6),
        name: "add",
        label: "Add",
        kind: "create",
        tableId: at(2),
        access: "owner",
        readOnly: false,
        fieldIds: [at(4)],
      },
    ],
  };
  const schemaSql = `CREATE TABLE items(id INTEGER PRIMARY KEY,name TEXT NOT NULL${extraField ? ", note TEXT" : ""});`;
  const operationSource =
    "globalThis.operations={list(ctx){return ctx.db.query('SELECT name FROM items ORDER BY id');},add(ctx,input){ctx.db.execute('INSERT INTO items(name) VALUES(?)',[input.name]);return null;}};";
  return {
    files: {
      [`${folder}/dataset.json`]: JSON.stringify(definition),
      [definition.schemaPath]: schemaSql,
      [definition.operationsPath]: operationSource,
    },
    revision: describeDatasetRevision({ definition, revision, schemaSql, operationSource }),
    operations: { list: at(5), add: at(6) },
    schemaSql,
    operationSource,
  };
}
