import { createHash } from "node:crypto";
import { join } from "node:path";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import { generateDatasetOperations } from "@dohc/security-contract/dataset-operations";
import type { StorageContext } from "../../sync-relay/src/storage/context";
import { createRelayDatasetHost } from "../../sync-relay/src/datasetHost";

const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const [DATASET, TABLE, KEY, ITEM, AMOUNT, PAID, LIST, CREATE, EDIT] = [
  1, 2, 3, 4, 5, 6, 7, 8, 9,
].map(id) as [string, string, string, string, string, string, string, string, string];
const field = (
  fieldId: string,
  name: string,
  sqlColumn: string,
  type: "text" | "number" | "checkbox",
) => ({ fieldId, name, sqlColumn, type, required: false, unique: false }) as const;
const definition: DatasetDefinition = {
  formatVersion: 1,
  datasetId: DATASET,
  name: "Trip budget",
  schemaPath: "trip/schema.sql",
  operationsPath: "trip/operations.js",
  tables: [
    {
      tableId: TABLE,
      name: "Trip budget",
      sqlName: "records",
      primaryKey: "id",
      fields: [
        {
          ...field(KEY, "Record ID", "id", "text"),
          required: true,
          unique: true,
          generated: "record-id",
        },
        field(ITEM, "Item", "item", "text"),
        field(AMOUNT, "Amount", "amount", "number"),
        field(PAID, "Paid", "paid", "checkbox"),
      ],
    },
  ],
  operations: [
    {
      operationId: LIST,
      name: "records.list",
      label: "View records",
      tableId: TABLE,
      kind: "read",
      access: "helper",
      readOnly: true,
      fieldIds: [KEY, ITEM, AMOUNT, PAID],
    },
    {
      operationId: CREATE,
      name: "records.create",
      label: "Create record",
      tableId: TABLE,
      kind: "create",
      access: "link",
      readOnly: false,
      fieldIds: [ITEM, AMOUNT, PAID],
    },
    {
      operationId: EDIT,
      name: "records.edit",
      label: "Edit record",
      tableId: TABLE,
      kind: "edit",
      access: "helper",
      readOnly: false,
      fieldIds: [ITEM, AMOUNT, PAID],
    },
  ],
};
const schemaSql = `CREATE TABLE records(id TEXT PRIMARY KEY NOT NULL,item TEXT,amount REAL,paid INTEGER,"_record_version" INTEGER NOT NULL DEFAULT 1) STRICT;`;
const operationSource = generateDatasetOperations(definition);
export const revision = describeDatasetRevision({
  definition,
  revision: 1,
  schemaSql,
  operationSource,
});

/** A real three-row "Trip budget" Collection at trip/dataset.json, in a workspace that user `owner` already owns. */
export async function openTripBudget(storage: StorageContext, root: string, workspaceId: string) {
  const owner = { kind: "named", workspaceId, userId: "owner" } as const;
  const stamp = {
    workspaceId,
    datasetId: DATASET,
    revision: 1,
    revisionSha256: revision.revisionSha256,
  };
  const host = await createRelayDatasetHost({
    storage,
    directory: join(root, "datasets"),
    blobDirectory: join(root, "blobs"),
    limits: { maxFiles: 20, maxMetadataBytes: 65536, maxBundleBytes: 65536 },
    publicEditRelease: undefined,
    onShutdownError(error) {
      throw error;
    },
  });
  await host.activate(owner, {
    workspaceId,
    revision,
    schemaSql,
    operationSource,
    capacityBytes: 1 << 20,
  });
  const manifest = JSON.stringify({ datasetId: DATASET });
  storage.putBlob({
    workspaceId,
    sha256: sha(manifest),
    content: Buffer.from(manifest),
    createdAtMs: 1,
  });
  storage.appendLogBatch({
    workspaceId,
    originId: "desktop",
    ops: [
      {
        originSeq: 0,
        opKind: "moment.append",
        recordedAtMs: 1,
        payloadJson: JSON.stringify({
          momentId: "manifest",
          versionId: "main",
          objectId: "dataset",
          path: "trip/dataset.json",
          recordedAtMs: 1,
          operation: "write",
          beforePresent: "null",
          payloadBeforeBlobSha256: null,
          payloadBeforePath: null,
          payloadAfterBlobSha256: sha(manifest),
          payloadAfterPath: "trip/dataset.json",
          payloadAfterContentKind: "text",
          payloadAfterByteLength: Buffer.byteLength(manifest),
          metadata: { origin: "api" },
        }),
      },
    ],
  });
  for (const [key, item, amount] of [
    ["flights", "Flights", 2560],
    ["hotel", "Hotel", 960],
    ["museum", "Museum passes", 120],
  ] as const)
    await host.invoke(owner, {
      ...stamp,
      operationId: CREATE,
      input: { values: { [ITEM]: item, [AMOUNT]: amount, [PAID]: false } },
      idempotencyKey: key,
    });
  /** An incompatible rules change. The old create name now means edit. */
  async function changeRules() {
    const changed = {
      ...definition,
      operations: definition.operations.map((op) => ({
        ...op,
        name:
          op.operationId === CREATE
            ? "records.edit"
            : op.operationId === EDIT
              ? "records.create"
              : op.name,
      })),
    };
    const source = generateDatasetOperations(changed);
    const next = describeDatasetRevision({
      definition: changed,
      revision: 2,
      schemaSql,
      operationSource: source,
    });
    const scope = { workspaceId, datasetId: DATASET };
    const preview = await host.prepareMigration(owner, {
      workspaceId,
      revision: next,
      schemaSql,
      operationSource: source,
      expected: host.approvedArtifacts(owner, scope).cursor,
      migrationSql: "SELECT 1;",
    });
    await host.approveMigration(owner, {
      ...scope,
      candidateId: preview.candidateId,
      checkpointSha256: preview.checkpointSha256,
    });
    return { ...stamp, revision: 2, revisionSha256: next.revisionSha256 };
  }
  const ownerRows = async (rules = stamp) =>
    (
      (
        await host.invoke(owner, {
          ...rules,
          operationId: LIST,
          input: {},
          idempotencyKey: crypto.randomUUID(),
        })
      ).result as { rows: { id: string; version: number; values: Record<string, unknown> }[] }
    ).rows;
  return { host, owner, stamp, ownerRows, changeRules };
}
