import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import {
  DATASET_METADATA_MAX_BYTES,
  datasetBaseFolder,
  datasetColumnFields,
  parseDatasetDefinition,
  type DatasetDefinition,
} from "@dohc/security-contract/dataset";

import {
  generateDatasetOperations,
  unfilledCreateField,
} from "@dohc/security-contract/dataset-operations";
import { generateDatasetSchema } from "@dohc/security-contract/dataset-schema";
export { hasGeneratedDatasetOperations } from "@dohc/security-contract/dataset-operations";
export { generateDatasetSchema };

const versionColumn = "_record_version";

function descriptorText(definition: DatasetDefinition) {
  const pretty = JSON.stringify(definition, null, 2) + "\n";
  if (Buffer.byteLength(pretty) <= DATASET_METADATA_MAX_BYTES) return pretty;
  const compact = JSON.stringify(definition);
  return Buffer.byteLength(compact) < DATASET_METADATA_MAX_BYTES ? compact + "\n" : compact;
}

/** Assign fresh paths to a working copy before validating and generating its sources. */
export function setDatasetRevisionPaths(
  definition: DatasetDefinition,
  currentRevision: number,
  operationsPath = definition.operationsPath,
) {
  const directory = posix.join(
    datasetBaseFolder(definition),
    "revisions",
    `${currentRevision + 1}-${randomUUID()}`,
  );
  definition.schemaPath = posix.join(directory, "schema.sql");
  definition.operationsPath = posix.join(directory, `operations${posix.extname(operationsPath)}`);
}

export function datasetRevisionSources(source: {
  definition: DatasetDefinition;
  schemaSql: string;
  operationSource: string;
  migrationSql: string;
}) {
  const { definition } = source;
  const directory = posix.dirname(definition.schemaPath);
  const descriptorPath = posix.join(directory, "revision.json");
  const migrationPath = posix.join(directory, "migration.sql");
  return {
    ...source,
    descriptorPath,
    migrationPath,
    files: {
      [descriptorPath]: descriptorText(definition),
      [definition.schemaPath]: source.schemaSql,
      [definition.operationsPath]: source.operationSource,
      [migrationPath]: source.migrationSql,
    },
  };
}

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
  if (definition.operations.some((operation) => unfilledCreateField(definition, operation)))
    throw new Error(
      "A create operation cannot fill a required field. Expose the field or define a default.",
    );
  const descriptor = posix.join(datasetBaseFolder(definition), "dataset.json");
  const descriptorContent = descriptorText(definition);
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
