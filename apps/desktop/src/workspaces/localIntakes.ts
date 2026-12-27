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
import { hasGeneratedDatasetSources } from "@dohc/app-backend-runtime/dataset-host";

/** Well above a person's links on one home, each a short form. */
export const INTAKE_LIMITS = { links: 64, fields: DATASET_MAX_FIELDS, recordBytes: 1024 * 1024 };
export const INTAKE_TABLE =
  "CREATE TABLE IF NOT EXISTS local_dataset_intakes(workspace_id TEXT NOT NULL,deployment_id TEXT NOT NULL,record TEXT NOT NULL,PRIMARY KEY(workspace_id,deployment_id)) STRICT";
const PHASES = ["starting", "live", "draining"] as const;
export const INTAKE_FIELD_TYPES = [
  "text",
  "number",
  "checkbox",
  "date",
  "url",
  "select",
  "multi-select",
] as const;
export type IntakeFieldType = (typeof INTAKE_FIELD_TYPES)[number];
export type IntakeFieldValue = string | number | boolean | string[] | null;
const intakeFieldTypeSet = new Set<string>(INTAKE_FIELD_TYPES);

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
const IntakeFieldSchema = z.strictObject({
  fieldId: id,
  name: label,
  required: z.boolean(),
  type: z.enum(INTAKE_FIELD_TYPES).optional(),
  options: z.array(label).min(1).max(200).optional(),
  hasDefault: z.boolean().optional(),
});
const IntakeSchema = z.strictObject({
  deploymentId: id,
  appRoot: path,
  serverUrl: address,
  relayUrl: address,
  userId: label,
  digest: sha256,
  listName: label,
  fields: z.array(IntakeFieldSchema).min(1).max(INTAKE_LIMITS.fields),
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
  /** First published ID on this link, so Copy app link always returns the exact same URL across updates. */
  linkPublicationId: label.optional(),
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

/**
 * Throws unless a saved link may become `next`: server, account, app, list and
 * link identity remain fixed, while phase, local/remote revisions and updated
 * publication details may advance.
 */
export function assertIntakeSuccessor(previous: IntakeRecord, next: IntakeRecord): void {
  const fixedIdentity = (record: IntakeRecord) =>
    JSON.stringify({
      deploymentId: record.deploymentId,
      appRoot: record.appRoot,
      serverUrl: record.serverUrl,
      relayUrl: record.relayUrl,
      userId: record.userId,
      datasetId: record.local.datasetId,
      readId: record.remote.readId,
      deleteId: record.remote.deleteId,
    });
  const previousLinkPub = previous.linkPublicationId ?? previous.publicationId;
  const nextLinkPub = next.linkPublicationId ?? next.publicationId;
  const drainingChangedRemote =
    previous.phase === "draining" &&
    (JSON.stringify(previous.remote) !== JSON.stringify(next.remote) ||
      previous.publicationId !== next.publicationId);
  if (
    fixedIdentity(previous) !== fixedIdentity(next) ||
    PHASES.indexOf(next.phase) < PHASES.indexOf(previous.phase) ||
    (previous.registered && !next.registered) ||
    (previous.grant && JSON.stringify(previous.grant) !== JSON.stringify(next.grant)) ||
    (previousLinkPub !== undefined &&
      nextLinkPub !== undefined &&
      previousLinkPub !== nextLinkPub) ||
    (previous.linkPublicationId !== undefined &&
      next.linkPublicationId !== previous.linkPublicationId) ||
    next.local.revision < previous.local.revision ||
    next.remote.revision < previous.remote.revision ||
    drainingChangedRemote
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

/** Throws unless `pinned` takes this link's responses: one generated, link-visible create over supported scalar/choice fields. */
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
  const selected = create.fieldIds.map((fieldId) => {
    const field = columns.find((column) => column.fieldId === fieldId);
    const prev = reviewed?.find((entry) => entry.fieldId === fieldId);
    if (
      !field ||
      !operation.fieldIds.includes(fieldId) ||
      (prev && field.required && !prev.required) ||
      (prev && (prev.type ?? "text") !== field.type) ||
      (prev?.options &&
        (!field.options || prev.options.some((option) => !field.options!.includes(option))))
    )
      throw new Error(
        `${pinned.definition.name}'s rules no longer take this link's responses. Review the list.`,
      );
    if (!intakeFieldTypeSet.has(field.type) || field.unique)
      throw new Error(
        `${field.name} can't be filled from a link. Choose text, number, checkbox, date, URL, or choice fields without unique values.`,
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

export function intakeChangeHint(record: IntakeRecord): string {
  return record.phase === "draining"
    ? `Wait for submissions from ${record.appRoot} to arrive.`
    : `End the link for ${record.appRoot} in Settings → Published apps and wait for all submissions to arrive.`;
}

/**
 * Returns an actionable refusal if migrating a local list to `next` would break
 * delivery for an already-published intake `record`, or null when the edit is
 * non-breaking (such as adding optional/defaulted fields, renaming, or adding options).
 */
export function intakeLocalCompatibilityRefusal(
  record: IntakeRecord,
  next: DatasetRevision,
  nextSchemaSql: string,
  nextOperationSource?: string,
): string | null {
  const hint = intakeChangeHint(record);
  if (!hasGeneratedDatasetSources(next, nextSchemaSql, nextOperationSource))
    return `Cannot switch to custom rules while ${record.appRoot} is published. ${hint}`;
  const operationId = intakeOperationId(record);
  const operation = next.definition.operations.find((op) => op.operationId === operationId);
  const table = next.definition.tables.find((entry) => entry.tableId === operation?.tableId);
  if (
    !table ||
    operation?.kind !== "create" ||
    operation.access !== "link" ||
    operation.rowFilter ||
    operation.rowStamp
  )
    return `Cannot remove or restrict the form's submit action while ${record.appRoot} is published. ${hint}`;
  const columns = datasetColumnFields(table);
  const primary = columns.find((field) => field.sqlColumn === table.primaryKey);
  if (primary?.type !== "text")
    return `Cannot change ${next.definition.name}'s record IDs while ${record.appRoot} is published. ${hint}`;
  const collectedIds = new Set(record.fields.map((field) => field.fieldId));
  for (const field of record.fields) {
    const nextField = columns.find((col) => col.fieldId === field.fieldId);
    if (!nextField || !operation.fieldIds.includes(field.fieldId))
      return `Cannot remove ${field.name} while ${record.appRoot} collects it. ${hint}`;
    if (nextField.unique)
      return `Cannot make ${field.name} unique while ${record.appRoot} collects it. ${hint}`;
    if (nextField.type !== (field.type ?? "text"))
      return `Cannot change ${field.name}'s type while ${record.appRoot} collects it. ${hint}`;
    if (!field.required && nextField.required)
      return `Cannot make ${field.name} required while ${record.appRoot} treats it as optional. ${hint}`;
    if (
      field.options &&
      (!nextField.options || field.options.some((opt) => !nextField.options!.includes(opt)))
    )
      return `Cannot remove an option from ${field.name} while ${record.appRoot} accepts it. ${hint}`;
  }
  for (const col of columns) {
    if (col === primary || collectedIds.has(col.fieldId)) continue;
    if (col.unique && col.default != null)
      return `Cannot require unique values with a default on ${col.name} while ${record.appRoot} is published. ${hint}`;
    if (col.required && !Object.hasOwn(col, "default"))
      return `Cannot require ${col.name} without a default while ${record.appRoot} is published. Add a default or make it optional, or ${hint.charAt(0).toLowerCase()}${hint.slice(1)}`;
  }
  return null;
}

/** Advances an intake's local binding after a compatible local list migration. */
export function advanceIntakeLocalBinding(
  record: IntakeRecord,
  next: DatasetRevision,
): IntakeRecord {
  const operationId = intakeOperationId(record);
  const operation = next.definition.operations.find((op) => op.operationId === operationId);
  const table = next.definition.tables.find((entry) => entry.tableId === operation?.tableId);
  const columns = table ? datasetColumnFields(table) : [];
  return {
    ...record,
    listName: next.definition.name,
    fields: record.fields.map((field) => {
      const nextField = columns.find((col) => col.fieldId === field.fieldId);
      if (!nextField) return field;
      const hasDefault = Object.hasOwn(nextField, "default");
      return {
        ...field,
        name: nextField.name,
        ...(hasDefault ? { hasDefault: true } : { hasDefault: undefined }),
      };
    }),
    local: {
      ...record.local,
      revision: next.revision,
      revisionSha256: next.revisionSha256,
    },
  };
}

const intakeFieldValue = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.string()),
  z.null(),
]);

function matchesFieldValue(
  field: IntakeRecord["fields"][number],
  value: Exclude<IntakeFieldValue, null>,
): boolean {
  const type = field.type ?? "text";
  switch (type) {
    case "text":
    case "date":
    case "url":
      return typeof value === "string";
    case "number":
      return typeof value === "number";
    case "checkbox":
      return typeof value === "boolean";
    case "select":
      return typeof value === "string" && (!field.options || field.options.includes(value));
    case "multi-select":
      return (
        Array.isArray(value) &&
        value.every((item) => !field.options || field.options.includes(item)) &&
        new Set(value).size === value.length
      );
  }
}

/**
 * The create input for one accepted response, the same for every retry. An
 * empty optional field is left out where the list stores empty anyway, and kept
 * as explicit `null` when the field has a default so defaults never overwrite blank values.
 */
export function intakeInput(
  record: IntakeRecord,
  values: Record<string, IntakeFieldValue>,
): { values: Record<string, IntakeFieldValue> } {
  const parsed = z.record(z.string(), intakeFieldValue).safeParse(values);
  if (!parsed.success) throw new Error("This response is invalid.");
  if (Object.keys(parsed.data).some((key) => !record.fields.some((field) => field.fieldId === key)))
    throw new Error("This response has fields the link does not collect.");
  const result: Record<string, IntakeFieldValue> = {};
  for (const field of record.fields) {
    const value = Object.hasOwn(parsed.data, field.fieldId) ? parsed.data[field.fieldId]! : null;
    if (value === null) {
      if (field.required) throw new Error(`This response has no ${field.name}.`);
      if (field.hasDefault) result[field.fieldId] = null;
      continue;
    }
    if (!matchesFieldValue(field, value)) throw new Error("This response is invalid.");
    result[field.fieldId] = value;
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
