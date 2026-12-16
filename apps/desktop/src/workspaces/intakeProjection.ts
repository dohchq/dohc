import { createHash } from "node:crypto";
import {
  parseAppPublicationCandidate,
  type AppPublicationCandidate,
} from "@dohc/security-contract/app-publication";
import {
  datasetColumnFields,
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
import type { ClosedAppBuild, ClosedAppBuildRequest } from "./closedAppCompiler";
import { hasGeneratedDatasetSources } from "./datasetFieldMigration";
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
  fields: Array<{ fieldId: string; name: string; required: boolean }>;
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

/**
 * Prepares a generated form for a link that takes entries while this computer is off.
 * The form compiles from main under INTAKE_APP_ROOT without app.publish.json, and writes
 * only to a new list on the relay with the form's text fields. Nothing else in the home,
 * including the local list's records, rules and paths, goes into the result.
 */
export async function prepareIntake(
  input: { workspaceId: string; appRoot: string; deploymentId: string },
  deps: AppPublicationPreparationDependencies & {
    host: Pick<LocalDatasetHost, "approvedArtifacts">;
  },
): Promise<PreparedIntake> {
  const { signal, assertCurrent } = deps;
  if (!randomId.test(input.deploymentId))
    throw new Error("dohc needs a new random ID to publish this app. Try again.");
  signal.throwIfAborted();
  assertCurrent();
  const prefix = `${input.appRoot}/`;
  const manifestPath = `${prefix}app.publish.json`;
  const rooted = (path: string) => `${INTAKE_APP_ROOT}/${path.slice(prefix.length)}`;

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
  let request: ClosedAppBuildRequest | undefined;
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
      async compile(local, compileSignal) {
        const outside = local.inputs.find((file) => !file.path.startsWith(prefix));
        if (outside)
          throw new Error(
            `${outside.path} is outside ${input.appRoot}. Move it into the app folder before publishing.`,
          );
        request = local;
        return deps.compile(local, compileSignal);
      },
    },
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
    !request ||
    !capability ||
    capability.kind !== "dataset" ||
    others.length ||
    capability.alias !== undefined ||
    capability.linkReads?.length ||
    capability.operationIds.length !== 1 ||
    capability.createFields?.length !== 1 ||
    appCandidate.external ||
    appCandidate.workSummary ||
    appCandidate.agent ||
    appCandidate.signIn
  )
    throw new Error(
      "A link app can only add records to one list. Remove its other lists, actions, sign-in, outside services and agent access.",
    );
  const revision = verified.get(capability.datasetId)!;
  const operation = revision.definition.operations.find(
    (candidate) => candidate.operationId === capability.operationIds[0],
  )!;
  const table = revision.definition.tables.find(
    (candidate) => candidate.tableId === operation.tableId,
  )!;
  const fieldIds = capability.createFields[0]!.fieldIds;
  if (
    operation.kind !== "create" ||
    operation.access !== "link" ||
    operation.rowStamp ||
    operation.rowFilter ||
    capability.createFields[0]!.operationId !== operation.operationId ||
    !fieldIds.length
  )
    throw new Error("Choose a form whose action adds a record from a link without sign-in.");
  if (input.deploymentId === revision.datasetId)
    throw new Error("dohc needs a new random ID to publish this app. Try again.");
  const columns = datasetColumnFields(table);
  const primary = columns.find((field) => field.sqlColumn === table.primaryKey)!;
  const selected = fieldIds.map((id) => columns.find((field) => field.fieldId === id)!);
  const unsupported = selected.find(
    (field) => field.type !== "text" || field.unique || Object.hasOwn(field, "default"),
  );
  if (unsupported)
    throw new Error(
      `${unsupported.name} can't be filled from a link. A link form fills only text fields with no default that needn't be unique.`,
    );
  const missing = columns.find(
    (field) =>
      field !== primary &&
      field.required &&
      !Object.hasOwn(field, "default") &&
      !fieldIds.includes(field.fieldId),
  );
  if (missing)
    throw new Error(
      `Add ${missing.name} to the form. Every record in ${revision.definition.name} needs it.`,
    );
  if (primary.type !== "text")
    throw new Error(`${revision.definition.name} numbers its records, so a link can't add to it.`);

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
        name: table.name,
        sqlName: "entries",
        primaryKey: "id",
        fields: [
          {
            fieldId: derivedId(input.deploymentId, "id"),
            name: "ID",
            sqlColumn: "id",
            type: "text",
            required: true,
            unique: true,
          },
          ...selected.map((field, index) => ({
            fieldId: field.fieldId,
            name: field.name,
            sqlColumn: `f${index + 1}`,
            type: "text" as const,
            required: field.required,
            unique: false,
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
  const projected = describeDatasetRevision({
    definition: generated.definition,
    revision: 1,
    schemaSql,
    operationSource,
  });

  // The manifest names local paths and the local list, so the published build leaves it out.
  const inputs = request.inputs
    .filter((file) => file.path !== manifestPath)
    .map(({ path, bytes, sha256 }) => ({ path: rooted(path), bytes, sha256 }));
  const packageMap = Object.fromEntries(
    Object.entries(request.packageMap ?? {}).map(([name, path]) => [name, rooted(path)]),
  );
  const built = await deps.compile(
    { entryPath: rooted(request.entryPath), inputs, packageMap, bounds: request.bounds },
    signal,
  );
  assertCurrent();
  signal.throwIfAborted();
  const candidate = parseAppPublicationCandidate(
    {
      versionId: "main",
      appRoot: INTAKE_APP_ROOT,
      entryPath: rooted(request.entryPath),
      packageMap,
      sourceRevision: built.sourceDigest,
      sourceDigest: built.sourceDigest,
      dependencyLockDigest: built.dependencyLockDigest,
      bundleDigest: built.bundleDigest,
      buildDigest: built.buildDigest,
      compilerIdentity: built.compiler,
      inputs: inputs.map(({ path, bytes, sha256 }) => ({
        path,
        sha256,
        byteLength: bytes.byteLength,
      })),
      dependencies: built.dependencyLock.map((file) => file.path),
      files: built.files.map(({ bytes: _, ...file }) => file),
      capabilities: [
        resolveAppDatasetCapability(
          {
            kind: "dataset",
            datasetId: projected.datasetId,
            revision: projected.revision,
            revisionSha256: projected.revisionSha256,
            operationIds: [operation.operationId],
            createFields: [{ operationId: operation.operationId, fieldIds }],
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
  const { name: _name, operations: _operations, alias: _alias, ...local } = capability;
  return {
    candidate,
    files: built.files.map((file) => ({ ...file, bytes: Uint8Array.from(file.bytes) })),
    local,
    listName: revision.definition.name,
    fields: selected.map(({ fieldId, name, required }) => ({ fieldId, name, required })),
    action: operation.label,
    projection: { revision: projected, schemaSql, operationSource },
    readId,
    deleteId,
  };
}
