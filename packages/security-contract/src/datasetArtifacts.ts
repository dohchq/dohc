import { createHash } from "node:crypto";
import {
  datasetDefinitionDigestContent,
  datasetRevisionDigestContent,
  parseDatasetDefinition,
  parseDatasetRevision,
  type DatasetDefinition,
  type DatasetOperation,
  type DatasetRevision,
} from "./dataset";
import {
  DATASET_ARTIFACT_BYTES,
  brokenDatasetOperations,
  completeDatasetOperations,
  generateDatasetOperations,
  hasGeneratedDatasetOperations,
  unfilledCreateField,
} from "./datasetOperations";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

function source(value: unknown): string {
  if (
    typeof value !== "string" ||
    !value.length ||
    Buffer.byteLength(value) > DATASET_ARTIFACT_BYTES ||
    value.includes("\0")
  ) {
    throw new Error("Invalid dataset source artifact.");
  }
  return value;
}

/** Content identity only. The host must separately obtain owner approval. */
/**
 * The principal a named person's data grant on a shared dataset is keyed by:
 * the workspace, the share grant they reach it through, and their account.
 * The relay derives it for each request; the owner's computer derives it to
 * match data grants to the people on its share roster.
 */
export function datasetPrincipalKey(workspaceId: string, grantId: string, userId: string): string {
  return createHash("sha256")
    .update(JSON.stringify(["dohc-dataset-principal-v1", workspaceId, grantId, userId]))
    .digest("hex");
}

export function describeDatasetRevision(input: {
  definition: DatasetDefinition;
  revision: number;
  schemaSql: string;
  operationSource: string;
}): DatasetRevision {
  const definition = parseDatasetDefinition(input.definition);
  const schemaSql = source(input.schemaSql),
    operationSource = source(input.operationSource);
  // Only dohc's generated operations apply row rules, so custom operation code can't claim them.
  if (
    definition.operations.some((operation) => operation.rowFilter || operation.rowStamp) &&
    !hasGeneratedDatasetOperations(operationSource, definition)
  )
    throw new Error(
      "Row rules need dohc's generated operations. Remove rowFilter and rowStamp, or remove the custom operation code and actions.",
    );
  const revision = parseDatasetRevision({
    datasetId: definition.datasetId,
    revision: input.revision,
    definition,
    definitionSha256: hash(datasetDefinitionDigestContent(definition)),
    schemaSha256: hash(schemaSql),
    operationsSha256: hash(operationSource),
    revisionSha256: "0".repeat(64),
  });
  revision.revisionSha256 = hash(datasetRevisionDigestContent(revision));
  return revision;
}

/**
 * The operation source to ask approval for, given a Collection's files and the rules approved before.
 * A file that still holds those rules stays as it is, so an update to dohc or a new name changes none.
 */
export function operationSourceToApprove(
  files: { definition: DatasetDefinition; schemaSql: string; operationSource: string },
  approved: DatasetRevision | null,
): string {
  const { definition, schemaSql, operationSource } = files;
  if (
    approved &&
    hash(operationSource) === approved.operationsSha256 &&
    hash(schemaSql) === approved.schemaSha256 &&
    // The same definition can list its parts in another order.
    (hash(datasetDefinitionDigestContent(definition)) === approved.definitionSha256 ||
      generateDatasetOperations(definition) === generateDatasetOperations(approved.definition))
  )
    return operationSource;
  // One that never worked doesn't hold up another change.
  const before = (operation: DatasetOperation) =>
    approved?.definition.operations.find(
      ({ operationId }) => operationId === operation.operationId,
    );
  const { unwritten, unfilled } = brokenDatasetOperations(files);
  const missing = unwritten.find((operation) => !before(operation));
  const generated =
    approved?.operationsSha256 ===
    hash(generateDatasetOperations(approved?.definition ?? definition));
  const short = unfilled.find(({ operation }) => {
    const earlier = generated ? before(operation) : undefined;
    return !(earlier && unfilledCreateField(approved!.definition, earlier));
  });
  if (short)
    throw new Error(
      `dohc can't write ${short.operation.name}, because it leaves out ${short.field.name}, which every record needs. Add that field to its fieldIds, or write its code in ${definition.operationsPath}.`,
    );
  if (missing) {
    const { sqlName } = definition.tables.find(({ tableId }) => tableId === missing.tableId)!;
    throw new Error(
      `${definition.operationsPath} has no code for ${missing.name}. Write it, or add this column to ${sqlName} in ${definition.schemaPath} and dohc writes it: "_record_version" INTEGER NOT NULL DEFAULT 1.`,
    );
  }
  return completeDatasetOperations(files);
}

/**
 * The revision a Collection's files describe, and the operation source it holds: the files as they are
 * when that is the revision `revisionSha256` names, and otherwise with the code dohc adds.
 */
export function describeDatasetFiles(
  files: Parameters<typeof describeDatasetRevision>[0],
  revisionSha256: string | undefined,
): { revision: DatasetRevision; operationSource: string } {
  const describe = (operationSource: string) => ({
    revision: describeDatasetRevision({ ...files, operationSource }),
    operationSource,
  });
  if (revisionSha256 !== undefined)
    try {
      const asTheyAre = describe(files.operationSource);
      if (asTheyAre.revision.revisionSha256 === revisionSha256) return asTheyAre;
    } catch {
      // Nobody could approve them as they are, such as an empty source.
    }
  return describe(completeDatasetOperations(files));
}

/**
 * What a person agrees to when they apply a change someone asked them to
 * apply: the revision it creates and the migration that gets there. The host
 * refuses an approval that names another digest.
 */
export function datasetChangeDigest(input: {
  revisionSha256: string;
  migrationSql: string;
}): string {
  return hash(
    JSON.stringify(["dohc-dataset-change-v1", input.revisionSha256, hash(input.migrationSql)]),
  );
}

/** Verify captured bytes, not paths that may have changed since preparation. */
export function verifyDatasetArtifacts(input: {
  revision: DatasetRevision;
  schemaSql: string;
  operationSource: string;
}): DatasetRevision {
  const revision = parseDatasetRevision(input.revision);
  const expected = describeDatasetRevision({
    definition: revision.definition,
    revision: revision.revision,
    schemaSql: input.schemaSql,
    operationSource: input.operationSource,
  });
  if (
    revision.definitionSha256 !== expected.definitionSha256 ||
    revision.schemaSha256 !== expected.schemaSha256 ||
    revision.operationsSha256 !== expected.operationsSha256 ||
    revision.revisionSha256 !== expected.revisionSha256
  ) {
    throw new Error("Dataset artifacts do not match the prepared revision.");
  }
  return expected;
}
