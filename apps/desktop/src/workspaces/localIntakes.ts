import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  DATASET_MAX_FIELDS,
  datasetColumnFields,
  parseDatasetBindingReference,
  type AppDatasetBinding,
  type DatasetRevision,
} from "@dohc/security-contract/dataset";
import { hasGeneratedDatasetRevision } from "@dohc/security-contract/dataset-authorization";
import { APP_PUBLICATION_MAX_FILES } from "@dohc/security-contract/app-publication";

/** Well above a person's links on one home, each a short form. */
export const INTAKE_LIMITS = { links: 64, fields: DATASET_MAX_FIELDS, recordBytes: 1024 * 1024 };
export const INTAKE_TABLE =
  "CREATE TABLE IF NOT EXISTS local_dataset_intakes(workspace_id TEXT NOT NULL,deployment_id TEXT NOT NULL,record TEXT NOT NULL,PRIMARY KEY(workspace_id,deployment_id)) STRICT";
const PHASES = ["starting", "live", "draining"] as const;

// Dataset, field and operation ids, as dataset definitions name them.
const id = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const label = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\0]*$/);
const path = z
  .string()
  .max(1024)
  .refine((value) =>
    value.split("/").every((part) => part && part !== "." && part !== ".." && !/[\\\0]/.test(part)),
  );
// A self-hosted server can be on this computer or a bare IP. Credentials and tokens never belong in a saved address.
const address = z
  .url({ protocol: /^https?$/ })
  .max(2048)
  .refine((value) => {
    const { username, password, search, hash } = new URL(value);
    return !username && !password && !search && !hash;
  });
const IntakeSchema = z.strictObject({
  deploymentId: id,
  appRoot: path,
  serverUrl: address,
  relayUrl: address,
  userId: label,
  digest: sha256,
  listName: label,
  fields: z
    .array(z.strictObject({ fieldId: id, name: label, required: z.boolean() }))
    .min(1)
    .max(INTAKE_LIMITS.fields),
  /** What the owner reviewed the link doing, as words. Checks and invocations use `intakeOperationId`. */
  action: label,
  files: z.array(path).min(1).max(APP_PUBLICATION_MAX_FILES),
  local: z.unknown(),
  remote: z.strictObject({
    revision: z.int().positive(),
    revisionSha256: sha256,
    readId: id,
    deleteId: id,
  }),
  /** Set once the server holds the link's empty list, before any grant, so a cancelled publish can be cleaned up. */
  registered: z.literal(true).optional(),
  grant: z.strictObject({ shareId: label, grantId: label }).optional(),
  publicationId: label.optional(),
  phase: z.enum(PHASES),
});

/**
 * A published link's intake as the owner confirmed it on this computer: the
 * server and account it was published with, the app, and the one local list
 * its accepted responses go to. Kept in the owner's local Collection store,
 * outside synced folders, with no credentials.
 */
export type IntakeRecord = Omit<z.infer<typeof IntakeSchema>, "local"> & {
  local: AppDatasetBinding;
};

export function parseIntakeRecord(value: unknown): IntakeRecord {
  const parsed = IntakeSchema.safeParse(value);
  if (!parsed.success)
    throw new Error("This link's saved details are invalid.", { cause: parsed.error });
  const record: IntakeRecord = {
    ...parsed.data,
    local: parseDatasetBindingReference(parsed.data.local),
  };
  const ids = record.fields.map((field) => field.fieldId);
  // The list is reached through one create on exactly these fields, and nothing else.
  const { operationIds, createFields, linkReads } = record.local;
  const create = createFields?.length === 1 ? createFields[0]! : undefined;
  if (
    new Set(ids).size !== ids.length ||
    new Set(record.files).size !== record.files.length ||
    record.deploymentId === record.local.datasetId ||
    operationIds.length !== 1 ||
    linkReads !== undefined ||
    create?.operationId !== operationIds[0] ||
    create.fieldIds.length !== ids.length ||
    ids.some((fieldId) => !create.fieldIds.includes(fieldId))
  )
    throw new Error("This link's saved details are invalid.");
  const bytes = Buffer.byteLength(JSON.stringify(record));
  if (bytes > INTAKE_LIMITS.recordBytes)
    throw new Error(
      `A link's saved details can be at most ${INTAKE_LIMITS.recordBytes} bytes. These are ${bytes} bytes.`,
    );
  return record;
}

/** Throws unless a saved link may become `next`: only its status, registration, grant and publication advance. */
export function assertIntakeSuccessor(previous: IntakeRecord, next: IntakeRecord): void {
  const fixed = ({
    phase: _p,
    registered: _r,
    grant: _g,
    publicationId: _id,
    ...rest
  }: IntakeRecord) => JSON.stringify(rest);
  if (
    fixed(previous) !== fixed(next) ||
    PHASES.indexOf(next.phase) < PHASES.indexOf(previous.phase) ||
    (previous.registered && !next.registered) ||
    (previous.grant && JSON.stringify(previous.grant) !== JSON.stringify(next.grant)) ||
    (previous.publicationId !== undefined && previous.publicationId !== next.publicationId)
  )
    throw new Error(
      "A published link keeps its server, account, app and list. End the link and publish again to change them.",
    );
}

/** The one create the link runs: the only operation id a saved link is trusted with. */
export const intakeOperationId = (record: IntakeRecord) => record.local.operationIds[0]!;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** The local app id, caller principal and per-response retry key: each fixed by the link, so retries survive a restart or End link. */
export const intakeAppId = (deploymentId: string) => `intake:${deploymentId}`;
export const intakePrincipal = (workspaceId: string, deploymentId: string) =>
  digest(["dohc-intake-link-v1", workspaceId, deploymentId]);
export function intakeRetryKey(deploymentId: string, rowId: string): string {
  if (!label.safeParse(rowId).success) throw new Error("This response is invalid.");
  return digest(["dohc-intake-response-v1", deploymentId, rowId]);
}

/** Throws unless `pinned` takes this link's responses: one generated, link-visible create over plain text fields. */
export function intakeColumns(
  pinned: DatasetRevision,
  binding: AppDatasetBinding,
  reviewed?: IntakeRecord["fields"],
) {
  const [operationId] = binding.operationIds;
  const operation = pinned.definition.operations.find((op) => op.operationId === operationId);
  const table = pinned.definition.tables.find((entry) => entry.tableId === operation?.tableId);
  const create = binding.createFields?.[0];
  if (
    !table ||
    operation?.kind !== "create" ||
    operation.access !== "link" ||
    operation.rowFilter ||
    operation.rowStamp ||
    !hasGeneratedDatasetRevision(pinned) ||
    !create?.fieldIds.length ||
    create.operationId !== operationId
  )
    throw new Error("Choose a form whose action adds a record from a link without sign-in.");
  const columns = datasetColumnFields(table);
  const primary = columns.find((field) => field.sqlColumn === table.primaryKey);
  if (primary?.type !== "text")
    throw new Error(`${pinned.definition.name} numbers its records, so a link can't add to it.`);
  const selected = create.fieldIds.map((id) => {
    const field = columns.find((column) => column.fieldId === id);
    if (
      !field ||
      !operation.fieldIds.includes(id) ||
      (reviewed && field.required && !reviewed.find((entry) => entry.fieldId === id)?.required)
    )
      throw new Error(
        `${pinned.definition.name}'s rules no longer take this link's responses. Review the list.`,
      );
    if (field.type !== "text" || field.unique || Object.hasOwn(field, "default"))
      throw new Error(
        `${field.name} can't be filled from a link. Choose text fields without defaults or unique values.`,
      );
    return field;
  });
  for (const field of columns) {
    if (field === primary || selected.includes(field)) continue;
    if (field.unique && field.default != null)
      throw new Error(
        `${field.name} needs a unique value. Every submission would get the same default.`,
      );
    if (field.required && !Object.hasOwn(field, "default"))
      throw new Error(
        `Add ${field.name} to the form. Every record in ${pinned.definition.name} needs it.`,
      );
  }
  return { operation, selected, fieldIds: create.fieldIds };
}

/**
 * The create input for one accepted response, the same for every retry. An
 * empty optional field is left out where the list stores empty anyway.
 */
export function intakeInput(
  record: IntakeRecord,
  values: Record<string, string | null>,
): { values: Record<string, string | null> } {
  const parsed = z.record(z.string(), z.string().nullable()).safeParse(values);
  if (!parsed.success) throw new Error("This response is invalid.");
  if (Object.keys(parsed.data).some((key) => !record.fields.some((field) => field.fieldId === key)))
    throw new Error("This response has fields the link does not collect.");
  const result: Record<string, string | null> = {};
  for (const field of record.fields) {
    const value = parsed.data[field.fieldId] ?? null;
    if (value === null && field.required) throw new Error(`This response has no ${field.name}.`);
    if (value !== null) result[field.fieldId] = value;
  }
  return { values: result };
}

/** This workspace's saved links. A damaged one is refused, never skipped. */
export function createIntakeStore(db: DatabaseSync, workspaceId: string) {
  const read = (json: unknown) => {
    try {
      return parseIntakeRecord(JSON.parse(String(json)));
    } catch (error) {
      throw new Error("A link saved on this computer is damaged.", { cause: error });
    }
  };
  const one = (sql: string, deploymentId: string) =>
    db
      .prepare(`${sql} FROM local_dataset_intakes WHERE workspace_id=? AND deployment_id=?`)
      .get(workspaceId, deploymentId);
  const bytesOf = (deploymentId: string) =>
    Number(one("SELECT length(CAST(record AS BLOB)) AS bytes", deploymentId)?.bytes ?? 0);
  return {
    list: () =>
      db
        .prepare(
          "SELECT record FROM local_dataset_intakes WHERE workspace_id=? ORDER BY deployment_id",
        )
        .all(workspaceId)
        .map((row) => read(row.record)),
    get(deploymentId: string): IntakeRecord | null {
      const row = one("SELECT record", deploymentId);
      return row ? read(row.record) : null;
    },
    count: () =>
      Number(
        db
          .prepare("SELECT count(*) AS count FROM local_dataset_intakes WHERE workspace_id=?")
          .get(workspaceId)!.count,
      ),
    /** Saves the link and returns the change in stored bytes. */
    put(record: IntakeRecord): number {
      const json = JSON.stringify(record),
        before = bytesOf(record.deploymentId);
      db.prepare(
        "INSERT INTO local_dataset_intakes VALUES(?,?,?) ON CONFLICT(workspace_id,deployment_id) DO UPDATE SET record=excluded.record",
      ).run(workspaceId, record.deploymentId, json);
      return Buffer.byteLength(json) - before;
    },
    /** Forgets the link and returns the stored bytes it released. */
    delete(deploymentId: string): number {
      const before = bytesOf(deploymentId);
      db.prepare("DELETE FROM local_dataset_intakes WHERE workspace_id=? AND deployment_id=?").run(
        workspaceId,
        deploymentId,
      );
      return before;
    },
  };
}
