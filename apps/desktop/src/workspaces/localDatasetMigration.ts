import { sameCursor } from "../datasetCursor";
import { createHash, randomUUID } from "node:crypto";
import type { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { isSharedWithMePath } from "@dohc/workspace-core";
import { isShareablePath } from "@dohc/security-contract/share-selector";
import { parseDatasetDefinition, type DatasetRevision } from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import { completeDatasetOperations } from "@dohc/security-contract/dataset-operations";
import type { DatasetCursor } from "@dohc/app-backend-runtime/journal";
import type { MigrateDatasetInput } from "@dohc/app-backend-runtime/dataset-host";
import { DatasetMigrationCandidate, type DatasetHistoryRevision } from "@dohc/cli/dataset";

type SourceAdapter = Pick<VersionedLiveAdapter, "captureSourceMetadata" | "hydrateCapturedSources">;
export interface LocalDatasetMigrationPreparation {
  preparationId: string;
  previousRevision: DatasetRevision;
  revision: DatasetRevision;
  expected: DatasetCursor;
  sourceDigest: string;
  approvalDigest: string;
  schemaSql: string;
  operationSource: string;
  migrationSql: string;
  expiresAtMs: number;
  candidate: DatasetMigrationCandidate;
}
interface PrepareLocalDatasetMigration {
  datasetId: string;
  descriptorPath: string;
  migrationPath: string | null;
  adapter: SourceAdapter;
  signal?: AbortSignal;
}
const maximumBytes = 256 * 1024;
const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const decode = (value: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(value);
const decodeAsStored = (value: Uint8Array) =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(value);
const allowed = (path: string) =>
  isShareablePath(path) &&
  !isSharedWithMePath(path) &&
  !path.toLowerCase().split("/").includes(".dohc");

interface MigrationAuthority {
  workspaceId: string;
  sourceWorkspaceId: string;
  /** Returns once the workspace the rules run in holds these captured files. */
  deliverSources?(files: Record<string, string>): Promise<void>;
  assertCurrent(): void;
  approvedArtifacts(
    datasetId: string,
  ):
    | { revision: DatasetRevision; cursor: DatasetCursor; active: boolean }
    | Promise<{ revision: DatasetRevision; cursor: DatasetCursor; active: boolean }>;
  prepareMigrationCandidate(input: MigrateDatasetInput): Promise<DatasetMigrationCandidate>;
  approveMigrationCandidate(input: {
    workspaceId: string;
    datasetId: string;
    candidateId: string;
    checkpointSha256: string;
    changeSha256?: string;
    approvalAgent?: import("@dohc/security-contract/approval-provenance").ApprovalAgent | null;
    signal?: AbortSignal;
  }): Promise<{ revision: DatasetRevision; cursor: DatasetCursor }>;
}
/** `changeSha256` names the change a person was asked to apply. */
type MigrationApproval = {
  preparationId: string;
  revisionSha256: string;
  approvalDigest: string;
  changeSha256?: string;
  signal?: AbortSignal;
};

async function assertMigrationCursor(dependencies: MigrationAuthority, expected: DatasetCursor) {
  dependencies.assertCurrent();
  const head = await dependencies.approvedArtifacts(expected.datasetId);
  dependencies.assertCurrent();
  if (!head.active || !sameCursor(expected, head.cursor))
    throw new Error("This Collection changed after review started. Prepare the change again.");
}

/** The caller consumes its saved review before entering this fresh approval authority. */
export async function approveLocalDatasetMigration(
  dependencies: MigrationAuthority,
  review: LocalDatasetMigrationPreparation,
  input: MigrationApproval,
) {
  dependencies.assertCurrent();
  input.signal?.throwIfAborted();
  if (
    review.preparationId !== input.preparationId ||
    review.expiresAtMs <= Date.now() ||
    review.revision.revisionSha256 !== input.revisionSha256 ||
    review.approvalDigest !== input.approvalDigest
  ) {
    throw new Error("This Collection approval expired or changed. Prepare the change again.");
  }
  await assertMigrationCursor(dependencies, review.expected);
  const result = await dependencies.approveMigrationCandidate({
    workspaceId: dependencies.workspaceId,
    datasetId: review.revision.datasetId,
    candidateId: review.candidate.candidateId,
    checkpointSha256: review.candidate.checkpointSha256,
    ...(input.changeSha256 === undefined ? {} : { changeSha256: input.changeSha256 }),
    signal: input.signal,
  });
  dependencies.assertCurrent();
  if (
    result.revision.revisionSha256 !== review.revision.revisionSha256 ||
    result.revision.datasetId !== review.revision.datasetId ||
    result.cursor.workspaceId !== dependencies.workspaceId ||
    result.cursor.datasetId !== review.revision.datasetId ||
    result.cursor.hostEpoch !== review.expected.hostEpoch ||
    result.cursor.approvedRevisionHash !== review.revision.revisionSha256 ||
    result.cursor.revision !== review.expected.revision + 1
  ) {
    throw new Error(
      "The server did not confirm this Collection change. Refresh the Collection before reviewing it again.",
    );
  }
  return result;
}

/** A review retains captured bytes and the complete data cursor, never paths to reread at approval. */
async function propose(
  dependencies: MigrationAuthority,
  previous: { revision: DatasetRevision; cursor: DatasetCursor },
  change: {
    revision: DatasetRevision;
    schemaSql: string;
    operationSource: string;
    migrationSql: string;
    sourceDigest: string;
    restore?: true;
    restoreRemovedField?: true;
  },
  signal: AbortSignal | undefined,
): Promise<LocalDatasetMigrationPreparation> {
  const { revision, schemaSql, operationSource, migrationSql, sourceDigest, restore } = change;
  await assertMigrationCursor(dependencies, previous.cursor);
  const candidate = DatasetMigrationCandidate.parse(
    await dependencies.prepareMigrationCandidate({
      workspaceId: dependencies.workspaceId,
      revision,
      expected: previous.cursor,
      schemaSql,
      operationSource,
      migrationSql,
      ...(restore ? { restore } : {}),
      ...(change.restoreRemovedField ? { restoreRemovedField: true } : {}),
      signal,
    }),
  );
  dependencies.assertCurrent();
  signal?.throwIfAborted();
  if (
    !sameCursor(candidate.expected, previous.cursor) ||
    candidate.approvedRevisionHash !== revision.revisionSha256 ||
    Boolean(candidate.restore) !== Boolean(restore) ||
    Boolean(candidate.restoredField) !== Boolean(change.restoreRemovedField) ||
    candidate.expiresAtMs <= Date.now()
  ) {
    throw new Error(
      "The Collection change differs from this review. Refresh the Collection and prepare it again.",
    );
  }
  const review = {
    preparationId: randomUUID(),
    previousRevision: previous.revision,
    revision,
    expected: previous.cursor,
    sourceDigest,
    schemaSql,
    operationSource,
    migrationSql,
    candidate,
    expiresAtMs: candidate.expiresAtMs,
  };
  return {
    ...review,
    approvalDigest: digest(JSON.stringify(["dohc-dataset-migration-review-v1", review])),
  };
}

/**
 * Undoes the Collection's latest rules change: the saved rules it replaced
 * come back, and so do the records as they were just before it. The host
 * refuses once a record is saved after the change. Workspace files stay as
 * they are.
 */
export async function prepareLocalDatasetRestore(
  dependencies: MigrationAuthority,
  input: {
    saved: DatasetHistoryRevision;
    restoreRemovedField?: boolean;
    signal?: AbortSignal;
  },
): Promise<LocalDatasetMigrationPreparation> {
  dependencies.assertCurrent();
  input.signal?.throwIfAborted();
  const previous = await dependencies.approvedArtifacts(input.saved.revision.datasetId);
  const { schemaSql, operationSource } = input.saved;
  return propose(
    dependencies,
    previous,
    {
      revision: describeDatasetRevision({
        definition: input.saved.revision.definition,
        revision: previous.revision.revision + 1,
        schemaSql,
        operationSource,
      }),
      schemaSql,
      operationSource,
      migrationSql: "SELECT 1;",
      sourceDigest: digest(
        JSON.stringify([
          input.restoreRemovedField ? "dohc-dataset-field-restore-v1" : "dohc-dataset-undo-v1",
          input.saved,
        ]),
      ),
      ...(input.restoreRemovedField ? { restoreRemovedField: true } : { restore: true }),
    },
    input.signal,
  );
}

export async function prepareLocalDatasetMigration(
  dependencies: MigrationAuthority,
  input: PrepareLocalDatasetMigration,
): Promise<LocalDatasetMigrationPreparation> {
  dependencies.assertCurrent();
  input.signal?.throwIfAborted();
  const abort = input.signal ?? new AbortController().signal;
  if (
    !allowed(input.descriptorPath) ||
    (input.migrationPath !== null && !allowed(input.migrationPath)) ||
    !["dataset.json", "revision.json"].includes(input.descriptorPath.split("/").at(-1)!)
  )
    throw new Error("Choose Collection sources in this workspace.");
  const current = (expected: DatasetCursor) => assertMigrationCursor(dependencies, expected);
  const previous = await dependencies.approvedArtifacts(input.datasetId);
  await current(previous.cursor);
  const capture = async (paths: string[]) => {
    await current(previous.cursor);
    input.signal?.throwIfAborted();
    const metadata = await input.adapter.captureSourceMetadata({
      workspaceId: dependencies.sourceWorkspaceId,
      versionId: "main",
      paths,
      bounds: { maxInputFiles: 4, maxInputBytes: maximumBytes * 4 },
      signal: abort,
    });
    const files = await input.adapter.hydrateCapturedSources(metadata, abort);
    await current(previous.cursor);
    input.signal?.throwIfAborted();
    if (
      metadata.workspaceId !== dependencies.sourceWorkspaceId ||
      files.length !== paths.length ||
      new Set(files.map((file) => file.path)).size !== paths.length ||
      files.some(
        (file) =>
          !paths.includes(file.path) ||
          file.bytes.byteLength > maximumBytes ||
          digest(file.bytes) !== file.sha256,
      )
    )
      throw new Error("Collection source capture failed. Prepare the change again.");
    return { metadata, files };
  };
  const first = await capture([input.descriptorPath]);
  const definition = parseDatasetDefinition(JSON.parse(decode(first.files[0]!.bytes)), {
    descriptorPath: input.descriptorPath,
  });
  if (definition.datasetId !== input.datasetId)
    throw new Error("These sources belong to another Collection. Choose the matching sources.");
  const paths =
    input.migrationPath === null
      ? [input.descriptorPath, definition.schemaPath, definition.operationsPath]
      : [
          input.descriptorPath,
          definition.schemaPath,
          definition.operationsPath,
          input.migrationPath,
        ];
  if (new Set(paths).size !== paths.length || paths.some((path) => !allowed(path)))
    throw new Error("Choose separate Collection source files in this workspace.");
  const captured = await capture(paths);
  if (
    captured.files.find((file) => file.path === input.descriptorPath)!.sha256 !==
    first.files[0]!.sha256
  )
    throw new Error("The Collection definition changed. Prepare the change again.");
  const read = (path: string) => decode(captured.files.find((file) => file.path === path)!.bytes);
  const schemaSql = read(definition.schemaPath),
    operationSource = completeDatasetOperations({
      definition,
      schemaSql,
      operationSource: read(definition.operationsPath),
    });
  const revision = describeDatasetRevision({
    definition,
    revision: previous.revision.revision + 1,
    schemaSql,
    operationSource,
  });
  let migrationSql: string;
  if (input.migrationPath === null) {
    if (revision.schemaSha256 !== previous.revision.schemaSha256)
      throw new Error(
        "The Collection schema changed. Provide a migrationPath with the SQL migration.",
      );
    migrationSql = "SELECT 1;";
  } else {
    migrationSql = read(input.migrationPath);
    if (!migrationSql.trim() || migrationSql.includes("\0"))
      throw new Error("The migration SQL is empty or invalid. Update it and prepare again.");
  }
  await dependencies.deliverSources?.(
    Object.fromEntries(captured.files.map((file) => [file.path, decodeAsStored(file.bytes)])),
  );
  return propose(
    dependencies,
    previous,
    {
      revision,
      schemaSql,
      operationSource,
      migrationSql,
      sourceDigest: captured.metadata.sourceDigest,
    },
    input.signal,
  );
}
