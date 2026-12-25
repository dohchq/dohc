import { createHash } from "node:crypto";
import {
  datasetDefinitionDigestContent,
  datasetRevisionDigestContent,
  parseDatasetDefinition,
  parseDatasetRevision,
  type DatasetDefinition,
  type DatasetRevision,
} from "./dataset";
import {
  completeDatasetOperations,
  generateDatasetOperations,
  hasGeneratedDatasetOperations,
  unwrittenDatasetOperations,
} from "./datasetOperations";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const ARTIFACT_BYTES = 256 * 1024;

function source(value: unknown): string {
  if (
    typeof value !== "string" ||
    !value.length ||
    Buffer.byteLength(value) > ARTIFACT_BYTES ||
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
 * Those stay as they are until the files change them, so an update to dohc or a new name changes none.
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
    generateDatasetOperations(definition) === generateDatasetOperations(approved.definition)
  )
    return operationSource;
  // One that never had code doesn't hold up another change.
  const before = new Set(approved?.definition.operations.map(({ operationId }) => operationId));
  const missing = unwrittenDatasetOperations(files).find(
    ({ operationId }) => !before.has(operationId),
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
  const completed = describe(completeDatasetOperations(files));
  if (
    revisionSha256 === undefined ||
    completed.revision.revisionSha256 === revisionSha256 ||
    completed.operationSource === files.operationSource
  )
    return completed;
  try {
    const asTheyAre = describe(files.operationSource);
    if (asTheyAre.revision.revisionSha256 === revisionSha256) return asTheyAre;
  } catch {
    // Nobody could approve them as they are, such as an empty source.
  }
  return completed;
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
