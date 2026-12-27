import { createHash } from "node:crypto";
import { carriesAppGrant } from "@dohc/security-contract/app-grants";
import {
  parseAppPublicationCandidate,
  type AppPublicationCandidate,
} from "@dohc/security-contract/app-publication";
import {
  type AppDatasetBinding,
  type DatasetDefinition,
  type DatasetRevision,
} from "@dohc/security-contract/dataset";
import {
  describeDatasetRevision,
  verifyDatasetArtifacts,
} from "@dohc/security-contract/dataset-artifacts";
import { resolveAppDatasetCapability } from "@dohc/security-contract/dataset-authorization";
import { secretPrefixLabel } from "@dohc/security-contract/secret-prefix";
import type { ClosedAppBuild } from "./closedAppCompiler";
import { hasGeneratedDatasetSources } from "@dohc/app-backend-runtime/dataset-host";
import { intakeColumns, type IntakeFieldType, type IntakeRecord } from "./localIntakes";
import { generateDatasetSources } from "./datasetGenerator";
import type { LocalDatasetHost } from "./localDatasetHost";
import {
  APP_PUBLICATION_LIMITS,
  prepareLocalAppPublication,
  type AppPublicationPreparationDependencies,
} from "./ownerAppPublication";

/** A published intake app compiles under this root, so no local folder name leaves the device. */
export const INTAKE_APP_ROOT = "app";
/** The owner's generated operations on the relay's intake list. Visitors can only create. */
export const INTAKE_READ_OPERATION = "intake.read";
export const INTAKE_DELETE_OPERATION = "intake.delete";

export interface PreparedIntake {
  /** What the relay publishes: the app compiled under INTAKE_APP_ROOT, bound to the intake list. */
  candidate: AppPublicationCandidate;
  files: ClosedAppBuild["files"];
  /** The local list and create action that accepted entries are delivered to. */
  local: AppDatasetBinding;
  listName: string;
  fields: IntakeRecord["fields"];
  /** The create action's label. */
  action: string;
  /** A new, empty generated list on the relay. Its ID is the deployment's. */
  projection: { revision: DatasetRevision; schemaSql: string; operationSource: string };
  readId: string;
  deleteId: string;
}

const randomId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A UUID derived from the deployment, so preparing the same source again gives the same list. */
function derivedId(deploymentId: string, role: string): string {
  const hex = createHash("sha256")
    .update(JSON.stringify(["dohc-intake-v1", deploymentId, role]))
    .digest("hex");
  const variant = "89ab"[Number.parseInt(hex[16]!, 16) & 3];
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export const INTAKE_NOT_EMPTY_MARKER = "intake_not_empty: ";

/**
 * Migration SQL that replaces the relay's intake table only when zero
 * undelivered submissions remain, so a concurrent visitor submission never gets
 * dropped during an in-place form schema update.
 */
export function buildIntakeMigrationSql(nextSchemaSql: string, currentTableSqlName = "entries") {
  const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
  const guard = "migration_00000000000000000000000000000001";
  return [
    `CREATE TABLE ${quote(guard)} (n INTEGER);`,
    `CREATE TRIGGER ${quote(`${guard}_check`)} BEFORE INSERT ON ${quote(guard)} BEGIN SELECT RAISE(ABORT, '${INTAKE_NOT_EMPTY_MARKER}Pending submissions arrived before updating the form.'); END;`,
    `INSERT INTO ${quote(guard)} SELECT 1 FROM ${quote(currentTableSqlName)} LIMIT 1;`,
    `DROP TABLE ${quote(guard)};`,
    `DROP TABLE ${quote(currentTableSqlName)};`,
    nextSchemaSql,
  ].join("\n");
}

/**
 * Prepares a generated form for a link that takes entries while this computer is off.
 * The form compiles from main under INTAKE_APP_ROOT without app.publish.json, and writes
 * only to a new or updated list on the relay with the form's fields. Nothing else in the home,
 * including the local list's records, rules and paths, goes into the result.
 */
export async function prepareIntake(
  input: {
    workspaceId: string;
    appRoot: string;
    deploymentId: string;
    previousRemote?: { revision: number; revisionSha256: string };
  },
  deps: AppPublicationPreparationDependencies & {
    host: Pick<LocalDatasetHost, "approvedArtifacts">;
  },
): Promise<PreparedIntake> {
  const { signal, assertCurrent } = deps;
  if (!randomId.test(input.deploymentId))
    throw new Error("dohc needs a new random ID to publish this app. Try again.");
  signal.throwIfAborted();
  assertCurrent();
  const readApproved = (datasetId: string) => {
    signal.throwIfAborted();
    const approved = deps.host.approvedArtifacts(datasetId);
    assertCurrent();
    if (!approved.active) throw new Error("This list is archived. Restore it before publishing.");
    const revision = verifyDatasetArtifacts(approved);
    if (!hasGeneratedDatasetSources(revision, approved.schemaSql))
      throw new Error(
        "This list runs custom rules. Only a list with dohc's own rules can take entries from a link.",
      );
    return revision;
  };

  const verified = new Map<string, DatasetRevision>();
  const prepared = await prepareLocalAppPublication(
    { workspaceId: input.workspaceId, appRoot: input.appRoot, versionId: "main" },
    {
      deferredWrites: deps.deferredWrites,
      adapter: deps.adapter,
      signal,
      assertCurrent,
      async resolveDatasetRevision(lookup) {
        const revision = readApproved(lookup.datasetId);
        verified.set(revision.datasetId, revision);
        return revision;
      },
      compile: deps.compile,
    },
    INTAKE_APP_ROOT,
  );
  if (prepared.likelySecrets.length)
    throw new Error(
      `Remove each likely secret token before publishing: ${prepared.likelySecrets
        .map((secret) => `${secret.path} has ${secretPrefixLabel(secret.prefix)}`)
        .join("; ")}.`,
    );

  const appCandidate = prepared.candidate;
  const [capability, ...others] = appCandidate.capabilities;
  if (
    !capability ||
    capability.kind !== "dataset" ||
    others.length ||
    capability.alias !== undefined ||
    capability.linkReads?.length ||
    capability.operationIds.length !== 1 ||
    capability.createFields?.length !== 1 ||
    carriesAppGrant(appCandidate)
  )
    throw new Error(
      "A link app can only add records to one list. Remove its other lists, actions, sign-in, outside services and agent access.",
    );
  const revision = verified.get(capability.datasetId)!;
  const { operation, selected, fieldIds } = intakeColumns(revision, capability);
  if (input.deploymentId === revision.datasetId)
    throw new Error("dohc needs a new random ID to publish this app. Try again.");
  let keyName = "ID";
  for (let n = 2; selected.some((field) => field.name === keyName); n++) keyName = "ID " + n;

  // The relay's list holds only the form's fields, under the local field IDs the bundle sends.
  const tableId = derivedId(input.deploymentId, "table");
  const readId = derivedId(input.deploymentId, "read");
  const deleteId = derivedId(input.deploymentId, "delete");
  const draft: DatasetDefinition = {
    formatVersion: 1,
    datasetId: input.deploymentId,
    name: revision.definition.name,
    schemaPath: "schema.sql",
    operationsPath: "operations.js",
    tables: [
      {
        tableId,
        name: "Entries",
        sqlName: "entries",
        primaryKey: "id",
        fields: [
          {
            fieldId: derivedId(input.deploymentId, "id"),
            name: keyName,
            sqlColumn: "id",
            type: "text",
            required: true,
            unique: true,
          },
          ...selected.map((field, index) => ({
            fieldId: field.fieldId,
            name: field.name,
            sqlColumn: `f${index + 1}`,
            type: field.type as IntakeFieldType,
            required: field.required,
            unique: false,
            ...(field.options ? { options: [...field.options] } : {}),
            ...(Object.hasOwn(field, "default") ? { default: field.default } : {}),
          })),
        ],
      },
    ],
    // Visitors keep the create's name, which the bundle calls. Reading values without the ID and deleting are the owner's.
    operations: (
      [
        [operation.operationId, operation.name, operation.label, "create", "link", fieldIds],
        [readId, INTAKE_READ_OPERATION, "Read entries", "read", "owner", fieldIds],
        [deleteId, INTAKE_DELETE_OPERATION, "Remove delivered entry", "delete", "owner", []],
      ] as const
    ).map(([operationId, name, label, kind, access, ids]) => ({
      operationId,
      name,
      label,
      tableId,
      kind,
      access,
      readOnly: kind === "read",
      fieldIds: [...ids],
    })),
  };
  const generated = generateDatasetSources(draft);
  const schemaSql = generated.files[generated.definition.schemaPath]!;
  const operationSource = generated.files[generated.definition.operationsPath]!;
  const baseRevision = input.previousRemote?.revision ?? 1;
  let projected = describeDatasetRevision({
    definition: generated.definition,
    revision: baseRevision,
    schemaSql,
    operationSource,
  });
  if (input.previousRemote && projected.revisionSha256 !== input.previousRemote.revisionSha256) {
    projected = describeDatasetRevision({
      definition: generated.definition,
      revision: baseRevision + 1,
      schemaSql,
      operationSource,
    });
  }

  const candidate = parseAppPublicationCandidate(
    {
      ...appCandidate,
      capabilities: [
        resolveAppDatasetCapability(
          {
            kind: "dataset",
            datasetId: projected.datasetId,
            revision: projected.revision,
            revisionSha256: projected.revisionSha256,
            operationIds: [operation.operationId],
            createFields: [{ operationId: operation.operationId, fieldIds }],
            ...(capability.fieldNames ? { fieldNames: true } : {}),
          },
          projected,
        ),
      ],
    },
    APP_PUBLICATION_LIMITS,
  );
  // Entries are delivered to the local list under these rules, so they must still be current.
  if (readApproved(revision.datasetId).revisionSha256 !== revision.revisionSha256)
    throw new Error("The list changed while dohc prepared the app. Prepare it again.");
  // Entries reach the local list by field ID, whatever the form's visitors send.
  const {
    name: _name,
    operations: _operations,
    alias: _alias,
    fieldNames: _names,
    ...local
  } = capability;
  return {
    candidate,
    files: prepared.files,
    local,
    listName: revision.definition.name,
    fields: selected.map((field) => ({
      fieldId: field.fieldId,
      name: field.name,
      required: field.required,
      type: field.type as IntakeFieldType,
      ...(field.options ? { options: [...field.options] } : {}),
      ...(Object.hasOwn(field, "default") ? { hasDefault: true } : {}),
    })),
    action: operation.label,
    projection: { revision: projected, schemaSql, operationSource },
    readId,
    deleteId,
  };
}
