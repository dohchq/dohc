import { generateDatasetOperations } from "@dohc/security-contract/dataset-operations";
import { generateDatasetSchema } from "../workspaces/datasetGenerator";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";

export const manifest = (extra: object = {}) =>
  Buffer.from(
    JSON.stringify({ entryPath: "index.js", inputs: ["index.js"], packageMap: {}, ...extra }),
  );
export const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export function setupResponsesDataset(
  source: Map<string, Uint8Array>,
  options: {
    revision?: number;
    includeRead?: boolean;
    fields?: "title" | "name" | "title-and-name";
  } = {},
) {
  const rev = options.revision ?? 1;
  const includeRead = options.includeRead ?? true;
  const includeNameField = (options.fields ?? "title-and-name") === "title-and-name";
  const primaryField = options.fields === "name" ? "Name" : "Title";
  const fields: DatasetDefinition["tables"][number]["fields"] = [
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
      name: primaryField,
      sqlColumn: primaryField.toLowerCase(),
      type: "text",
      required: true,
      unique: false,
    },
    ...(includeNameField
      ? [
          {
            fieldId: id(7),
            name: "Name",
            sqlColumn: "name",
            type: "text" as const,
            required: false,
            unique: false,
          },
        ]
      : []),
  ];
  const definition: DatasetDefinition = {
    formatVersion: 1,
    datasetId: id(1),
    name: "Responses",
    schemaPath: "private/schema.sql",
    operationsPath: "private/actions.js",
    tables: [
      {
        tableId: id(2),
        name: "Responses",
        sqlName: "responses",
        primaryKey: "id",
        fields,
      },
    ],
    operations: [
      {
        operationId: id(5),
        name: "submit",
        label: "Submit",
        tableId: id(2),
        kind: "create",
        access: "link",
        readOnly: false,
        fieldIds: [id(4)],
      },
      ...(includeRead
        ? [
            {
              operationId: id(6),
              name: "list",
              label: "List",
              tableId: id(2),
              kind: "read" as const,
              access: "helper" as const,
              readOnly: true,
              fieldIds: includeNameField ? [id(3), id(4), id(7)] : [id(3), id(4)],
            },
          ]
        : []),
    ],
  };
  const schemaSql = generateDatasetSchema(definition);
  const operationSource = generateDatasetOperations(definition);
  const revision = describeDatasetRevision({
    definition,
    revision: rev,
    schemaSql,
    operationSource,
  });
  const approved = {
    revision,
    schemaSql,
    operationSource,
    active: true,
    cursor: {
      workspaceId: "w",
      datasetId: id(1),
      hostEpoch: "epoch",
      approvedRevisionHash: revision.revisionSha256,
      revision: 0,
      digest: "0".repeat(64),
    },
    checkpointSha256: "2".repeat(64),
  };
  source.set("private/dataset.json", Buffer.from(JSON.stringify(definition)));
  source.set(
    "app/app.publish.json",
    manifest({
      dataset: {
        kind: "dataset",
        datasetPath: "private/dataset.json",
        revision: rev,
        revisionSha256: revision.revisionSha256,
        operationIds: includeRead ? [id(5), id(6)] : [id(5)],
        createFields: [{ operationId: id(5), fieldIds: [id(4)] }],
      },
    }),
  );

  return approved;
}
