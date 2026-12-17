import { posix } from "node:path";
import {
  DATASET_METADATA_MAX_BYTES,
  datasetBaseFolder,
  datasetColumnFields,
  parseDatasetDefinition,
  type DatasetDefinition,
} from "@dohc/security-contract/dataset";

import { generateDatasetOperations } from "@dohc/security-contract/dataset-operations";
import { generateDatasetSchema } from "@dohc/security-contract/dataset-schema";
export { hasGeneratedDatasetOperations } from "@dohc/security-contract/dataset-operations";
export { generateDatasetSchema };

const versionColumn = "_record_version";

/** Generates initial, editable sources. Callers must never replace existing sources with this output. */
export function generateDatasetSources(value: DatasetDefinition): {
  definition: DatasetDefinition;
  files: Record<string, string>;
} {
  const definition = parseDatasetDefinition(value);
  for (const table of definition.tables) {
    const primary = datasetColumnFields(table).find(
      (field) => field.sqlColumn === table.primaryKey,
    )!;
    const creates = definition.operations.filter(
      (operation) => operation.tableId === table.tableId && operation.kind === "create",
    );
    if (
      primary.type === "text" &&
      creates.length &&
      creates.every((operation) => !operation.fieldIds.includes(primary.fieldId))
    )
      primary.generated = "record-id";
  }
  for (const operation of definition.operations)
    if (operation.kind === "edit") operation.reversible = true;
  if (definition.operations.some((operation) => operation.kind === "action"))
    throw new Error(
      "Custom actions need authored operation source. Create that source before approving this Collection.",
    );
  if (
    definition.tables.some((table) =>
      datasetColumnFields(table).some((field) => field.sqlColumn.toLowerCase() === versionColumn),
    )
  )
    throw new Error("The field column _record_version is reserved. Choose another column name.");
  for (const operation of definition.operations.filter(
    (operation) => operation.kind === "create",
  )) {
    const table = definition.tables.find((table) => table.tableId === operation.tableId)!;
    for (const field of datasetColumnFields(table)) {
      if (
        field.required &&
        !Object.hasOwn(field, "default") &&
        !operation.fieldIds.includes(field.fieldId) &&
        !(field.sqlColumn === table.primaryKey && field.type === "text")
      ) {
        throw new Error(
          "A create operation cannot fill a required field. Expose the field or define a default.",
        );
      }
    }
  }
  const descriptor = posix.join(datasetBaseFolder(definition), "dataset.json");
  const prettyDescriptor = JSON.stringify(definition, null, 2) + "\n";
  const descriptorContent =
    Buffer.byteLength(prettyDescriptor, "utf8") <= DATASET_METADATA_MAX_BYTES
      ? prettyDescriptor
      : JSON.stringify(definition) + "\n";
  const schemaSql = generateDatasetSchema(definition);
  const operationSource = generateDatasetOperations(definition);
  for (const [label, content] of [
    [descriptor, descriptorContent],
    [definition.schemaPath, schemaSql],
    [definition.operationsPath, operationSource],
  ] as const) {
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > DATASET_METADATA_MAX_BYTES) {
      throw new Error(
        `Generated ${label} is ${bytes} bytes, exceeding the ${DATASET_METADATA_MAX_BYTES} byte limit.`,
      );
    }
  }
  return {
    definition,
    files: {
      [descriptor]: descriptorContent,
      [definition.schemaPath]: schemaSql,
      [definition.operationsPath]: operationSource,
    },
  };
}
