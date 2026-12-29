import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { isAppBackendRuntimeError } from "@dohc/app-backend-runtime";
import { DatasetHostError } from "@dohc/app-backend-runtime/dataset-error";
import { JournalError, RETRY_KEY_USED } from "@dohc/app-backend-runtime/journal";
import {
  isDatasetReopenWaitError,
  isDatasetWorkerFailure,
} from "@dohc/app-backend-runtime/supervisor";
import {
  APP_BACKEND_INPUT_BYTES,
  AppBackendLimitError,
  parseAppBackendJson,
  parseAppBackendUploadMeta,
  type AppBackendJson,
} from "@dohc/security-contract/app-backend";
import { DATASET_STORAGE_FULL, type DatasetDescription } from "@dohc/security-contract/dataset";
import { supportsDatasetSort } from "@dohc/security-contract/dataset-sort";
import { CollectionTableView } from "@dohc/workspace-contracts/canvas";
import { DRAIN_TIMEOUT_HEADER, jsonResponse } from "@dohc/service-http";
import { UnauthorizedError, type AccountSession } from "@dohc/workspace-auth/session";
import { PHONE_RECORD_BATCH, phoneWire } from "@dohc/workspace-contracts/phone-reads";
import { hiddenFile } from "./accountFeed";
import { createAppBackendAdmission } from "./appBackendAdmission";
import type { AppBackendAuth } from "./appBackendAuthority";
import type { RelayDatasetHost } from "./datasetHost";
import { exactRecord, firstTableRead as readOperation } from "./recordReads";
import { badRequest, notFound, RelayError, relayError, RELAY_ERROR_MESSAGES } from "./errors";
import type { SyncRelayStorage } from "./storage";
import { accountIsFenced } from "./storage/accountDeletion";
import { guardedStreamResponse } from "./linkResponseStreams";
import { collectionFilePaths } from "./storage/collectionFilePresence";
import type { StorageContext } from "./storage/context";
import { streamedBody } from "./streamedBody";

// The phone reads its account's transactional Collections through each table's own read operation, changes one
// field of a record through the field's edit operation, and adds and deletes records through the table's create and
// delete operations, as the desktop does. The account route has checked the sign-in, its fence, the person's place in
// the workspace and their Show on phone. Someone a canvas is shared with acts through their own grant, so the dataset
// host gives them only what that grant reaches. A Collection that is
// archived, still importing, or whose dataset.json is missing or under a hidden path answers as one that doesn't exist.

export const PHONE_COLLECTION_PAGE = 50;
const RELATION_LABEL_LIMIT = 100;
const RELATION_LABEL_PAGES = 5;
const RELATION_LABEL_MAX = 500;
const RELATION_KEY_FALLBACK_MAX = 200;
const RELATION_KEY_BATCH = 8;
/**
 * How many of a batch's lookups one request of the sign-in's allowance covers. Its 2 a second then come to 20 lookups a
 * second, the pace its owner's computer has on the same host (`organizer` in appBackendAdmission.ts).
 */
const RECORDS_PER_REQUEST = 10;
/** The rows one batch answers with, as much as one read's own result can hold. */
const RECORD_BATCH_BYTES = 256 * 1024;
/** Worker failures of the lookup that was running. The next one gets a worker again. */
const LOOKUP_FAILURES = new Set([
  "worker_budget",
  "worker_stalled",
  "worker_deadline",
  "worker_stopped",
]);
/** When a batch stops starting lookups, so a slow table shows its first cards soon and not all at the end. */
const RECORD_BATCH_MS = 2_000;

const OPERATIONS = new Set([
  "collections",
  "collection",
  "collectionRecords",
  "collectionRecordsById",
  "collectionEdit",
  "collectionCreate",
  "collectionSaved",
  "collectionDelete",
  "collectionRelationOptions",
  "collectionAttachmentUpload",
  "collectionAttachmentRead",
]);

/** They reach the relay's dataset host, so they need no server copy. */
export function isPhoneCollectionOperation(name: string): boolean {
  return OPERATIONS.has(name);
}

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const FILE_ID = /^[A-Za-z0-9_-]{16,128}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const EDITABLE = new Set([
  "text",
  "number",
  "checkbox",
  "date",
  "select",
  "multi-select",
  "url",
  "attachment",
]);
/** What the host says when a request names rules it has replaced: nothing ran, and the same request never can. */
const RULES_REPLACED = "The Collection's rules changed. Its owner must approve this access again.";
const RULES_DISALLOW =
  "The Collection's rules no longer allow this change, so dohc did not save it.";

const isRecordId = (value: unknown): value is string | number =>
  (typeof value === "string" && value.length > 0 && value.length <= 1024) ||
  (typeof value === "number" && Number.isSafeInteger(value));
const isRelationKey = (value: unknown): value is string | number =>
  (typeof value === "string" && value.length > 0 && value.length <= 1024) ||
  (typeof value === "number" && Number.isFinite(value));
const relationKeys = (relation: { many: boolean }, raw: unknown) =>
  relation.many
    ? Array.isArray(raw)
      ? raw.filter(isRelationKey)
      : []
    : isRelationKey(raw)
      ? [raw]
      : [];
/** Whether the whole Collection can't be read for now, so no other lookup would do better. */
const isListFailure = (error: unknown) =>
  isDatasetReopenWaitError(error) ||
  (isDatasetWorkerFailure(error) &&
    (error.retryAfterMs !== undefined || !LOOKUP_FAILURES.has(error.code)));
/** The IDs a batch asks for, each once. 1 and "1" are two IDs. */
function recordBatch(value: unknown): (string | number)[] {
  if (!Array.isArray(value) || !value.length || !value.every(isRecordId))
    throw badRequest("Invalid Collection arguments.");
  if (value.length > PHONE_RECORD_BATCH)
    throw badRequest(
      `This asks for ${value.length} records, and one request reads at most ${PHONE_RECORD_BATCH}.`,
    );
  return [...new Set(value)];
}
const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1;

type DescribedField = DatasetDescription["tables"][number]["fields"][number];
type DescribedRelation = NonNullable<Extract<DescribedField, { relation?: unknown }>["relation"]>;
type RelationTarget = {
  datasetId: string;
  revision: number;
  revisionSha256: string;
  fieldId: string;
  readOperationId: string;
  labelFieldId: string | null;
};

function fieldOf(description: DatasetDescription, tableId: string, fieldId: string) {
  return description.tables
    .find((table) => table.tableId === tableId)
    ?.fields.find((field) => field.fieldId === fieldId);
}

const initialValue = (field: DescribedField): AppBackendJson =>
  field.type === "button"
    ? null
    : (field.default ??
      (field.type === "checkbox"
        ? false
        : field.type === "multi-select" || field.relation?.many
          ? []
          : null));

function readRows(result: AppBackendJson, max: number) {
  if (
    !result ||
    typeof result !== "object" ||
    Array.isArray(result) ||
    !Array.isArray(result.rows) ||
    result.rows.length > max ||
    !Object.hasOwn(result, "nextCursor")
  )
    throw relayError("conflict", "This Collection's read gave an answer dohc can't show.");
  return { rows: result.rows, nextCursor: result.nextCursor };
}

function relationOption(row: unknown, fieldId: string, labelFieldId: string | null) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  const values = (row as Record<string, unknown>).values;
  if (!values || typeof values !== "object" || Array.isArray(values)) return null;
  const key = (values as Record<string, unknown>)[fieldId];
  if (!isRelationKey(key)) return null;
  const raw = labelFieldId ? (values as Record<string, unknown>)[labelFieldId] : undefined;
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  const label = trimmed.slice(0, RELATION_LABEL_MAX) || String(key);
  return { value: key, label };
}

function searchTerm(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > 200)
    throw badRequest("Invalid Collection arguments.");
  return value.length > 0 ? value : undefined;
}

function args(value: unknown, required: string[], optional: string[] = []) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw badRequest("Invalid Collection arguments.");
  const keys = Object.keys(value);
  if (
    required.some((key) => !keys.includes(key)) ||
    keys.some((key) => !required.includes(key) && !optional.includes(key))
  )
    throw badRequest("Invalid Collection arguments.");
  return value as Record<string, unknown>;
}
function id(value: unknown): string {
  if (typeof value !== "string" || !ID.test(value)) throw notFound();
  return value;
}
/** A read's cursor, as the read gave it: the last record's ID and its sort value. The read checks the value. */
function cursor(value: unknown): { id: string | number; value: AppBackendJson } | undefined {
  if (value === undefined || value === null) return undefined;
  const { id: key, value: sorted } = args(value, ["id", "value"]);
  if (!isRecordId(key)) throw badRequest("Invalid Collection cursor.");
  try {
    return { id: key, value: parseAppBackendJson(sorted, APP_BACKEND_INPUT_BYTES) };
  } catch {
    throw badRequest("Invalid Collection cursor.");
  }
}

/** The list was restored since the change was made, so its record versions and receipts are another history's. */
class HistoryChanged extends Error {}

/** Bound to one request, including its receipt and any failed check inside the host. */
type DeleteCheck = {
  tableId?: string;
  denied?: boolean;
  signedOut?: UnauthorizedError;
  changed?: boolean;
  finish?: () => boolean;
};

export function createPhoneCollections(options: {
  storage: SyncRelayStorage;
  /** Absent while this server keeps no Collections. */
  host:
    | Pick<
        RelayDatasetHost,
        | "list"
        | "describe"
        | "hostEpoch"
        | "invoke"
        | "dataUpload"
        | "dataReadFile"
        | "ownerRecordReads"
        | "savedCreate"
      >
    | undefined;
}) {
  const storage = options.storage as StorageContext;
  // One upload a person at a time, and a few file reads, as the dataset routes admit them.
  const admit = createAppBackendAdmission();

  // The fence, the person's place in the workspace and their Show on phone. Plain reads, so the dataset host runs this
  // inside the read too.
  function holds(userId: string, workspaceId: string): void {
    if (accountIsFenced(storage, userId) || storage.phoneRole(userId, workspaceId) === null)
      throw notFound();
  }
  // Its dataset.json is on main, and neither where it was approved nor where it is now is hidden.
  function visible(workspaceId: string, datasetId: string): boolean {
    const paths = collectionFilePaths(storage, workspaceId, datasetId);
    return (
      paths !== null &&
      paths.current !== null &&
      !hiddenFile(paths.approved) &&
      !hiddenFile(paths.current)
    );
  }
  function describe(
    host: NonNullable<typeof options.host>,
    auth: AppBackendAuth,
    workspaceId: string,
    datasetId: string,
  ): DatasetDescription {
    if (!visible(workspaceId, datasetId)) throw notFound();
    // The owner's authority describes an archived one, which answers as missing rather than refused. A grant's
    // authority is refused one as archived, which answers the same.
    if (auth.kind === "named" && auth.grantId !== undefined) {
      try {
        return host.describe(auth, { workspaceId, datasetId });
      } catch (error) {
        if (error instanceof DatasetHostError && error.code === "conflict") throw notFound();
        throw error;
      }
    }
    const description = host.describe(auth, { workspaceId, datasetId, includeArchived: true });
    if (description.archived) throw notFound();
    return description;
  }
  function relationTarget(
    host: NonNullable<typeof options.host>,
    auth: AppBackendAuth,
    workspaceId: string,
    source: DatasetDescription,
    relation: DescribedRelation,
    cache?: Map<string, RelationTarget | null>,
  ): RelationTarget | null {
    const cacheKey = cache
      ? `${relation.datasetId}\0${relation.tableId}\0${relation.fieldId}`
      : null;
    if (cache && cacheKey && cache.has(cacheKey)) return cache.get(cacheKey)!;
    const remember = (value: RelationTarget | null) => {
      if (cache && cacheKey) cache.set(cacheKey, value);
      return value;
    };
    if (!visible(workspaceId, relation.datasetId)) return remember(null);
    let target: DatasetDescription;
    if (relation.datasetId === source.datasetId) target = source;
    else {
      try {
        target = describe(host, auth, workspaceId, relation.datasetId);
      } catch (error) {
        if (
          (error instanceof RelayError && error.code === "not_found") ||
          (error instanceof DatasetHostError &&
            (error.code === "not_authorized" || error.code === "conflict"))
        )
          return remember(null);
        throw error;
      }
    }
    const table = target.tables.find((t) => t.tableId === relation.tableId);
    const read = target.operations.find(
      (op) =>
        op.tableId === relation.tableId &&
        op.kind === "read" &&
        op.profile !== "bulk" &&
        op.readOnly &&
        op.fieldIds.includes(relation.fieldId),
    );
    const keyField = table?.fields.find((f) => f.fieldId === relation.fieldId);
    if (!table || !read || !keyField || keyField.type === "button") return remember(null);
    const textFields = table.fields.filter(
      (f) =>
        f.type === "text" &&
        !("generated" in f && f.generated) &&
        f.fieldId !== relation.fieldId &&
        read.fieldIds.includes(f.fieldId),
    );
    const label = textFields.find((f) => f.fieldId !== table.primaryKeyFieldId) ?? textFields[0];
    return remember({
      datasetId: target.datasetId,
      revision: target.revision,
      revisionSha256: target.revisionSha256,
      fieldId: relation.fieldId,
      readOperationId: read.operationId,
      labelFieldId: label?.fieldId ?? null,
    });
  }
  const canInput = (
    host: NonNullable<typeof options.host>,
    auth: AppBackendAuth,
    workspaceId: string,
    description: DatasetDescription,
    field: DescribedField,
    cache?: Map<string, RelationTarget | null>,
  ) =>
    field.type !== "button" &&
    !field.generated &&
    (EDITABLE.has(field.type) ||
      (field.type === "relation" &&
        field.relation !== undefined &&
        relationTarget(host, auth, workspaceId, description, field.relation, cache) !== null));
  const editOperation = (
    host: NonNullable<typeof options.host>,
    auth: AppBackendAuth,
    workspaceId: string,
    description: DatasetDescription,
    tableId: string,
    field: DescribedField,
    cache?: Map<string, RelationTarget | null>,
  ) =>
    canInput(host, auth, workspaceId, description, field, cache) &&
    readOperation(description, tableId)?.fieldIds.includes(field.fieldId)
      ? description.operations.find(
          (operation) =>
            operation.tableId === tableId &&
            operation.kind === "edit" &&
            !operation.readOnly &&
            operation.profile !== "bulk" &&
            operation.fieldIds.includes(field.fieldId),
        )
      : undefined;
  const writeOperation = (
    description: DatasetDescription,
    tableId: string,
    kind: "create" | "delete",
  ) =>
    readOperation(description, tableId)
      ? description.operations.find(
          (operation) =>
            operation.tableId === tableId &&
            operation.kind === kind &&
            !operation.readOnly &&
            operation.profile !== "bulk",
        )
      : undefined;
  function createSpec(
    host: NonNullable<typeof options.host>,
    auth: AppBackendAuth,
    workspaceId: string,
    description: DatasetDescription,
    tableId: string,
    cache?: Map<string, RelationTarget | null>,
  ) {
    const create = writeOperation(description, tableId, "create");
    const table = description.tables.find((table) => table.tableId === tableId);
    const key = table?.primaryKeyFieldId;
    if (!create || !table || !key || !readOperation(description, tableId)?.fieldIds.includes(key))
      return undefined;
    if (
      create.fieldIds.some((fid) => {
        const f = table.fields.find((item) => item.fieldId === fid);
        return !f || f.type === "button" || f.generated;
      })
    )
      return undefined;
    const fields: Array<Record<string, unknown>> = [];
    const allowedFieldIds = new Set<string>();
    for (const field of table.fields) {
      if (!create.fieldIds.includes(field.fieldId) || field.type === "button" || field.generated)
        continue;
      if (!canInput(host, auth, workspaceId, description, field, cache)) {
        const init = initialValue(field);
        if (
          field.required &&
          (init === null || init === "" || (Array.isArray(init) && !init.length))
        )
          return undefined;
        continue;
      }
      allowedFieldIds.add(field.fieldId);
      fields.push({
        fieldId: field.fieldId,
        name: field.name,
        type: field.type,
        required: field.required,
        ...(Object.hasOwn(field, "default") ? { default: field.default } : {}),
        ...(field.options ? { options: field.options } : {}),
        ...(field.type === "relation" && field.relation
          ? { relation: { many: field.relation.many } }
          : {}),
      });
    }
    return { create, fields, allowedFieldIds };
  }
  // A file still waiting to attach has no name.
  function fileNames(workspaceId: string, datasetId: string, fileIds: ReadonlySet<string>) {
    const names: Record<string, string> = {};
    const read = storage.db.prepare(
      "SELECT metadata FROM sync_relay_dataset_files WHERE workspace_id=? AND dataset_id=? AND file_id=? AND attached_revision IS NOT NULL",
    );
    for (const fileId of fileIds) {
      const row = read.get(workspaceId, datasetId, fileId);
      const name: unknown = row && JSON.parse(String(row.metadata)).name;
      if (typeof name === "string") names[fileId] = name;
    }
    return names;
  }

  async function run(
    input: {
      caller: AccountSession;
      /** The canvas share grant the caller acts through, or null for the owner. */
      grant: { grantId: string } | null;
      /** Only lists with an operation still allowed by this canvas invitation. */
      canvas?: { writeRevision?: string };
      /** What still lets the caller in. The phone's sign-in fence, place in the workspace and Show on phone by default. */
      holds?(): void;
      workspaceId: string;
      operation: string;
      args: unknown;
      authorize(): Promise<void>;
      /**
       * Takes one more request from the sign-in's allowance, or says it's spent. Only a route that passes it reads
       * records in batches, so a shared canvas and a named list don't.
       */
      spend?(): boolean;
      signal: AbortSignal;
      /** An attachment upload's request: what the file is in `x-dohc-app-meta`, its bytes as the body. */
      upload?: Request;
    },
    deletion?: DeleteCheck,
  ): Promise<unknown> {
    const { caller, workspaceId, operation, authorize } = input;
    const userId = caller.userId;
    const host = options.host;
    const checkStanding = input.holds ?? (() => holds(userId, workspaceId));
    const stillHolds = deletion
      ? () => {
          try {
            checkStanding();
          } catch (error) {
            deletion.denied = true;
            throw error;
          }
        }
      : checkStanding;
    // The host checks the guard at admission and again inside the read or the commit.
    const guarded = (check: () => void): AppBackendAuth => ({
      kind: "named",
      workspaceId,
      userId,
      ...(input.grant ? { grantId: input.grant.grantId } : {}),
      launch: { authorizeOperation: check, recheck: authorize },
    });
    const auth = guarded(stillHolds);
    const unsupported = (field: DescribedField) =>
      input.canvas && (field.type === "attachment" || field.type === "relation");
    const canCreate = (
      table: DatasetDescription["tables"][number],
      operation: { fieldIds: readonly string[] },
    ) =>
      !input.canvas ||
      !table.fields.some(
        (field) => operation.fieldIds.includes(field.fieldId) && unsupported(field),
      );
    if (operation === "collections") {
      const { cursor: after } = args(input.args, [], ["cursor"]);
      if (after !== undefined) id(after);
      if (!host) return phoneWire("collections", { collections: [], nextCursor: null });
      if (input.canvas) {
        // The host's cursor can name a list whose file is hidden. Page on visible IDs only.
        const collections: { datasetId: string; name: string }[] = [];
        let cursor = after as string | undefined;
        do {
          const page = host.list(auth, {
            workspaceId,
            limit: PHONE_COLLECTION_PAGE,
            after: cursor,
          });
          for (const dataset of page.datasets) {
            if (
              !dataset.operations.length ||
              dataset.archived ||
              !visible(workspaceId, dataset.datasetId)
            )
              continue;
            if (collections.length === PHONE_COLLECTION_PAGE)
              return phoneWire("collections", {
                collections,
                nextCursor: collections.at(-1)!.datasetId,
              });
            collections.push({ datasetId: dataset.datasetId, name: dataset.name });
          }
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        return phoneWire("collections", { collections, nextCursor: null });
      }
      const page = host.list(auth, {
        workspaceId,
        limit: PHONE_COLLECTION_PAGE,
        ...(after === undefined ? {} : { after: after as string }),
      });
      return phoneWire("collections", {
        collections: page.datasets
          .filter((dataset) => !dataset.archived && visible(workspaceId, dataset.datasetId))
          .map(({ datasetId, name }) => ({ datasetId, name })),
        nextCursor: page.nextCursor,
      });
    }
    if (!host) throw notFound();
    const allowedDescription = (datasetId: string) => {
      try {
        const description = describe(host, auth, workspaceId, datasetId);
        if (input.canvas && !description.operations.length) throw notFound();
        if (
          deletion?.tableId &&
          (!description.tables.some((table) => table.tableId === deletion.tableId) ||
            !writeOperation(description, deletion.tableId, "delete"))
        )
          throw notFound();
        return description;
      } catch (error) {
        if (deletion) deletion.denied = true;
        throw error;
      }
    };
    // Names the list's current run of changes without showing the host's own ID for it.
    const historyOf = (datasetId: string) =>
      createHash("sha256")
        .update(
          JSON.stringify([
            "dohc-list-history-v1",
            workspaceId,
            datasetId,
            host.hostEpoch({ workspaceId, datasetId }),
          ]),
        )
        .digest("hex");
    if (operation === "collection") {
      const datasetId = id(args(input.args, ["datasetId"]).datasetId);
      const description = allowedDescription(datasetId);
      const recordReads =
        !input.grant && !input.canvas
          ? host.ownerRecordReads(auth, { workspaceId, datasetId }, description.revisionSha256)
          : undefined;
      const targetCache = new Map<string, RelationTarget | null>();
      return {
        datasetId,
        name: description.name,
        ...(input.canvas?.writeRevision ? { writeRevision: input.canvas.writeRevision } : {}),
        // The rules this description is of, which a change names. Never the operations or their source.
        revision: description.revision,
        revisionSha256: description.revisionSha256,
        history: historyOf(datasetId),
        supportsDeleteHistory: true,
        ...(input.spend ? { readsRecordsById: true } : {}),
        tables: description.tables.map((table) => {
          // Only what the read gives, so a field it leaves out never shows as empty or unchecked.
          const read = readOperation(description, table.tableId);
          const fields = table.fields.flatMap((field) => {
            if (
              field.type === "button" ||
              field.generated ||
              !read?.fieldIds.includes(field.fieldId)
            )
              return [];
            const target =
              field.type === "relation" && field.relation
                ? relationTarget(host, auth, workspaceId, description, field.relation, targetCache)
                : null;
            const edit = unsupported(field)
              ? undefined
              : editOperation(
                  host,
                  auth,
                  workspaceId,
                  description,
                  table.tableId,
                  field,
                  targetCache,
                );
            return [
              {
                fieldId: field.fieldId,
                name: field.name,
                type: field.type,
                ...(field.options ? { options: field.options } : {}),
                ...(target && field.relation ? { relation: { many: field.relation.many } } : {}),
                editable: edit !== undefined,
                reversible: edit?.reversible === true,
              },
            ];
          });
          const spec = createSpec(host, auth, workspaceId, description, table.tableId, targetCache);
          const creation = spec && canCreate(table, spec.create) ? spec : undefined;
          return {
            tableId: table.tableId,
            name: table.name,
            primaryFieldId: fields.some((field) => field.fieldId === table.primaryKeyFieldId)
              ? table.primaryKeyFieldId!
              : null,
            fields,
            createFields: creation?.fields ?? [],
            canRead: !!read,
            ...(read &&
            table.primaryKeyFieldId &&
            read.fieldIds.includes(table.primaryKeyFieldId) &&
            recordReads?.has(read.operationId)
              ? { canPlaceRecords: true }
              : {}),
            canCreate: creation !== undefined,
            canDelete: writeOperation(description, table.tableId, "delete") !== undefined,
          };
        }),
      };
    }
    // Nothing awaits between these checks and the answer.
    const answers = async (datasetId: string): Promise<DatasetDescription> => {
      await authorize();
      stillHolds();
      return allowedDescription(datasetId);
    };
    // A write's key and rules stamp. The key is the phone's own, kept for a retry; the owner's keys are shared with the
    // desktop's, so only a random one.
    const stamped = (body: Record<string, unknown>) => {
      const { revision, revisionSha256, idempotencyKey } = body;
      if (
        typeof idempotencyKey !== "string" ||
        !ID.test(idempotencyKey) ||
        !isCount(revision) ||
        typeof revisionSha256 !== "string" ||
        !SHA256.test(revisionSha256)
      )
        throw badRequest("Invalid Collection arguments.");
      return { revision, revisionSha256, idempotencyKey };
    };
    const isLimitError = (error: unknown): error is Error =>
      error instanceof AppBackendLimitError ||
      (error instanceof Error && error.name === "AppBackendLimitError");
    const visibleAuth = (datasetId: string, extraGuard?: () => void) =>
      guarded(() => {
        stillHolds();
        if (!visible(workspaceId, datasetId)) {
          if (deletion) deletion.denied = true;
          throw notFound();
        }
        extraGuard?.();
      });
    // The history a write was made for, which a phone names only to a server that gave it one.
    const namedHistory = (body: Record<string, unknown>) => {
      const { history } = body;
      if (history === undefined) return undefined;
      if (typeof history !== "string" || !SHA256.test(history))
        throw badRequest("Invalid Collection arguments.");
      return history;
    };
    const historyChanged = async (datasetId: string) => {
      await answers(datasetId);
      return { historyChanged: true };
    };
    const refusedHere = { refused: { code: "forbidden", message: RULES_DISALLOW } };
    const commit = async (
      datasetId: string,
      stamp: ReturnType<typeof stamped>,
      operationId: string,
      operationInput: AppBackendJson,
      extraGuard?: () => void,
      history?: string,
    ): Promise<{ receipt: Record<string, AppBackendJson> | null } | { answer: object }> => {
      if (input.canvas) {
        const current = allowedDescription(datasetId);
        if (current.revision !== stamp.revision || current.revisionSha256 !== stamp.revisionSha256)
          return { answer: { rulesChanged: true } };
      }
      let result: AppBackendJson;
      try {
        // The phone's stamp, not the description's: a retry sends what its first try sent. The operation checks the
        // values, which the route read as JSON.
        const guard = () => {
          extraGuard?.();
          if (history !== undefined && historyOf(datasetId) !== history) {
            if (deletion) deletion.changed = true;
            throw new HistoryChanged();
          }
        };
        ({ result } = await host.invoke(visibleAuth(datasetId, guard), {
          workspaceId,
          datasetId,
          ...stamp,
          operationId,
          input: operationInput,
          signal: input.signal,
        }));
      } catch (error) {
        if (error instanceof HistoryChanged) return { answer: await historyChanged(datasetId) };
        if (isAppBackendRuntimeError(error)) {
          await answers(datasetId);
          return {
            answer: { refused: { code: error.refusal.code, message: error.refusal.message } },
          };
        }
        if (isLimitError(error)) {
          await answers(datasetId);
          return {
            answer: { refused: { code: "resource_limit", message: error.message } },
          };
        }
        // A key used before for another payload: the phone resends a write unchanged, so its operation or rules
        // changed between tries, and the first try may have saved.
        if (
          (error instanceof DatasetHostError &&
            error.code === "conflict" &&
            error.message === RULES_REPLACED) ||
          (error instanceof JournalError &&
            error.code === "conflict" &&
            error.message === RETRY_KEY_USED)
        ) {
          await answers(datasetId);
          return { answer: { rulesChanged: true } };
        }
        throw error;
      }
      await answers(datasetId);
      return {
        receipt: result && typeof result === "object" && !Array.isArray(result) ? result : null,
      };
    };
    if (operation === "collectionSaved") {
      const body = args(input.args, ["datasetId", "tableId", "idempotencyKey"]);
      const datasetId = id(body.datasetId),
        tableId = id(body.tableId),
        idempotencyKey = id(body.idempotencyKey);
      const check = () => {
        stillHolds();
        allowedDescription(datasetId);
      };
      await authorize();
      check();
      const saved = host.savedCreate(
        auth,
        { workspaceId, datasetId, tableId, idempotencyKey },
        check,
      );
      check();
      return { saved };
    }
    if (operation === "collectionCreate") {
      const body = args(
        input.args,
        ["datasetId", "tableId", "revision", "revisionSha256", "idempotencyKey"],
        ["values", "history"],
      );
      const datasetId = id(body.datasetId),
        tableId = id(body.tableId),
        stamp = stamped(body),
        history = namedHistory(body);
      let supplied: Record<string, AppBackendJson> | undefined;
      if (body.values !== undefined) {
        if (!body.values || typeof body.values !== "object" || Array.isArray(body.values))
          throw badRequest("Invalid Collection arguments.");
        try {
          supplied = parseAppBackendJson(body.values) as Record<string, AppBackendJson>;
        } catch {
          throw badRequest("Invalid Collection arguments.");
        }
        if (Object.keys(supplied).some((key) => !ID.test(key)))
          throw badRequest("Invalid Collection arguments.");
      }
      const description = allowedDescription(datasetId);
      if (history !== undefined && historyOf(datasetId) !== history)
        return historyChanged(datasetId);
      const table = description.tables.find((table) => table.tableId === tableId);
      if (!table) throw notFound();
      const creation = createSpec(host, auth, workspaceId, description, tableId);
      if (
        !creation ||
        !canCreate(table, creation.create) ||
        (supplied && Object.keys(supplied).some((k) => !creation.allowedFieldIds.has(k)))
      )
        return refusedHere;
      const values: Record<string, AppBackendJson> = {};
      for (const fieldId of creation.create.fieldIds) {
        const field = table.fields.find((item) => item.fieldId === fieldId)!;
        values[fieldId] =
          supplied && Object.hasOwn(supplied, fieldId) ? supplied[fieldId]! : initialValue(field);
      }
      const suppliedRelFields = supplied
        ? Object.keys(supplied).filter((fid) =>
            table.fields.some((item) => item.fieldId === fid && item.type === "relation"),
          )
        : [];
      const done = await commit(
        datasetId,
        stamp,
        creation.create.operationId,
        { values },
        suppliedRelFields.length
          ? () => {
              const latest = createSpec(
                host,
                auth,
                workspaceId,
                allowedDescription(datasetId),
                tableId,
              );
              if (!latest || suppliedRelFields.some((fid) => !latest.allowedFieldIds.has(fid)))
                throw notFound();
            }
          : undefined,
        history,
      );
      if ("answer" in done) return done.answer;
      const { receipt } = done;
      if (!receipt || !isRecordId(receipt.id) || !isCount(receipt.version))
        throw relayError("conflict", "This Collection's create gave an answer dohc can't show.");
      return { saved: { id: receipt.id, version: receipt.version } };
    }
    if (operation === "collectionDelete" && deletion) {
      const target = input.args as Record<string, unknown> | null;
      const datasetId = id(target?.datasetId),
        tableId = id(target?.tableId);
      deletion.tableId = tableId;
      let history: string | undefined;
      const permitted = () => {
        stillHolds();
        return allowedDescription(datasetId);
      };
      deletion.finish = () => {
        permitted();
        return history !== undefined && historyOf(datasetId) !== history;
      };
      await authorize();
      const description = permitted();
      const body = args(
        input.args,
        [
          "datasetId",
          "tableId",
          "recordId",
          "expectedVersion",
          "revision",
          "revisionSha256",
          "idempotencyKey",
        ],
        ["history"],
      );
      const stamp = stamped(body);
      const { recordId, expectedVersion } = body;
      if (!isRecordId(recordId) || !isCount(expectedVersion))
        throw badRequest("Invalid Collection arguments.");
      history = namedHistory(body);
      if (history === undefined)
        return {
          refused: {
            code: "update_required",
            message:
              "Update dohc to delete records. In a browser, reload the page. If you already tried to delete this record, check whether it’s still in the list.",
          },
        };
      if (historyOf(datasetId) !== history) return { historyChanged: true };
      const remove = writeOperation(description, tableId, "delete");
      if (!remove) throw notFound();
      const done = await commit(
        datasetId,
        stamp,
        remove.operationId,
        {
          id: recordId,
          expectedVersion,
        },
        permitted,
        history,
      );
      return "answer" in done ? done.answer : { saved: {} };
    }
    if (operation === "collectionEdit") {
      const body = args(
        input.args,
        [
          "datasetId",
          "tableId",
          "recordId",
          "fieldId",
          "value",
          "expectedVersion",
          "revision",
          "revisionSha256",
          "idempotencyKey",
        ],
        ["history"],
      );
      const datasetId = id(body.datasetId),
        tableId = id(body.tableId),
        fieldId = id(body.fieldId),
        stamp = stamped(body),
        history = namedHistory(body);
      const { recordId, value, expectedVersion } = body;
      if (!isRecordId(recordId) || !isCount(expectedVersion))
        throw badRequest("Invalid Collection arguments.");
      const description = allowedDescription(datasetId);
      if (history !== undefined && historyOf(datasetId) !== history)
        return historyChanged(datasetId);
      const field = fieldOf(description, tableId, fieldId);
      if (!field) throw notFound();
      if (unsupported(field)) return refusedHere;
      const edit = editOperation(host, auth, workspaceId, description, tableId, field);
      if (!edit) return refusedHere;
      const done = await commit(
        datasetId,
        stamp,
        edit.operationId,
        {
          id: recordId,
          expectedVersion,
          values: { [fieldId]: value as AppBackendJson },
        },
        field.type === "relation"
          ? () => {
              const latest = allowedDescription(datasetId);
              const latestField = fieldOf(latest, tableId, fieldId);
              if (
                !latestField ||
                !editOperation(host, auth, workspaceId, latest, tableId, latestField)
              )
                throw notFound();
            }
          : undefined,
        history,
      );
      if ("answer" in done) return done.answer;
      const { receipt } = done;
      const prior = receipt?.priorValues;
      if (
        !receipt ||
        !isCount(receipt.version) ||
        (prior !== undefined &&
          (!prior || typeof prior !== "object" || Array.isArray(prior) || !(fieldId in prior)))
      )
        throw relayError("conflict", "This Collection's edit gave an answer dohc can't show.");
      return {
        saved: {
          version: receipt.version,
          ...(prior === undefined ? {} : { priorValue: prior[fieldId] ?? null }),
        },
      };
    }
    const invokeTarget = (datasetId: string, target: RelationTarget, opInput: AppBackendJson) =>
      host.invoke(
        guarded(() => {
          stillHolds();
          if (!visible(workspaceId, datasetId) || !visible(workspaceId, target.datasetId))
            throw notFound();
        }),
        {
          workspaceId,
          datasetId: target.datasetId,
          revision: target.revision,
          revisionSha256: target.revisionSha256,
          operationId: target.readOperationId,
          input: opInput,
          idempotencyKey: randomUUID(),
          signal: input.signal,
        },
      );
    if (operation === "collectionRelationOptions") {
      const body = args(input.args, ["datasetId", "tableId", "fieldId"], ["search", "after"]);
      const datasetId = id(body.datasetId),
        tableId = id(body.tableId),
        fieldId = id(body.fieldId),
        after = cursor(body.after),
        search = searchTerm(body.search);
      const description = allowedDescription(datasetId);
      const pickTarget = (desc: DatasetDescription) => {
        const field = fieldOf(desc, tableId, fieldId);
        if (field?.type !== "relation" || !field.relation) return null;
        if (
          editOperation(host, auth, workspaceId, desc, tableId, field) === undefined &&
          !createSpec(host, auth, workspaceId, desc, tableId)?.allowedFieldIds.has(fieldId)
        )
          return null;
        return relationTarget(host, auth, workspaceId, desc, field.relation);
      };
      const target = pickTarget(description);
      if (!target) throw notFound();
      const verify = async () => {
        if (!isDeepStrictEqual(pickTarget(await answers(datasetId)), target)) throw notFound();
      };
      let raw: AppBackendJson;
      try {
        ({ result: raw } = await invokeTarget(datasetId, target, {
          limit: PHONE_COLLECTION_PAGE,
          ...(after ? { after } : {}),
          ...(search ? { search } : {}),
        }));
      } catch (error) {
        if (search && isAppBackendRuntimeError(error) && error.refusal.code === "invalid_input") {
          await verify();
          return { options: [], nextCursor: null, searchUnsupported: true };
        }
        throw error;
      }
      await verify();
      const page = readRows(raw, PHONE_COLLECTION_PAGE);
      const seen = new Set<string>();
      const options: Array<{ value: string | number; label: string }> = [];
      for (const row of page.rows) {
        const opt = relationOption(row, target.fieldId, target.labelFieldId);
        if (!opt) continue;
        const encoded = JSON.stringify(opt.value);
        if (!seen.has(encoded)) {
          seen.add(encoded);
          options.push(opt);
        }
      }
      return { options, nextCursor: page.nextCursor };
    }
    if (operation === "collectionAttachmentUpload") {
      const raw = input.upload?.headers.get("x-dohc-app-meta");
      let meta: unknown;
      try {
        if (raw && raw.length <= 4096) meta = JSON.parse(decodeURIComponent(raw));
      } catch {}
      const body = args(meta, [
        "datasetId",
        "tableId",
        "fieldId",
        "revision",
        "revisionSha256",
        "idempotencyKey",
        "name",
        "contentType",
        "byteLength",
      ]);
      const datasetId = id(body.datasetId),
        tableId = id(body.tableId),
        fieldId = id(body.fieldId),
        stamp = stamped(body);
      let upload: ReturnType<typeof parseAppBackendUploadMeta>;
      try {
        upload = parseAppBackendUploadMeta({
          authorityRevision: stamp.revision,
          idempotencyKey: stamp.idempotencyKey,
          name: body.name,
          contentType: body.contentType,
          byteLength: body.byteLength,
        });
      } catch (error) {
        if (isLimitError(error)) throw error;
        throw badRequest(error instanceof Error ? error.message : "Invalid attachment upload.");
      }
      const description = allowedDescription(datasetId);
      const field = fieldOf(description, tableId, fieldId);
      if (field?.type !== "attachment") throw notFound();
      if (
        !editOperation(host, auth, workspaceId, description, tableId, field) &&
        !createSpec(host, auth, workspaceId, description, tableId)?.allowedFieldIds.has(fieldId)
      )
        return refusedHere;
      // The body arrives at no less than 128 KiB/s after a minute's grace, read only once the host has checked the
      // quota and admitted it, and the sign-in is checked again before each part goes on.
      const deadline = AbortSignal.timeout(60_000 + Math.ceil(upload.byteLength / 131.072));
      const signal = AbortSignal.any([input.signal, storage.unavailable, deadline]);
      let release: (() => void) | undefined, arriving: ReturnType<typeof streamedBody> | undefined;
      try {
        const writer = host.dataUpload(
          visibleAuth(datasetId),
          { workspaceId, datasetId, ...stamp, fieldId, ...upload },
          signal,
        );
        release = admit(
          {
            dataset: JSON.stringify([workspaceId, datasetId]),
            participant: userId,
            owner: input.grant ? null : userId,
          },
          "upload",
          Date.now(),
        );
        arriving = streamedBody(input.upload!, {
          refusal: "Invalid attachment upload.",
          idleMs: 30_000,
          byteLength: upload.byteLength,
          signal,
          check: writer.check,
        });
        const parts = arriving.chunks;
        const uploaded = await writer.write(
          (async function* () {
            for await (const part of parts) {
              await authorize();
              yield part;
            }
          })(),
        );
        await answers(datasetId);
        return uploaded;
      } catch (error) {
        if (deadline.aborted && error === deadline.reason) throw relayError("server_busy");
        if (
          error instanceof DatasetHostError &&
          error.code === "conflict" &&
          error.message === RULES_REPLACED
        ) {
          await answers(datasetId);
          return { rulesChanged: true };
        }
        throw error;
      } finally {
        arriving?.end();
        release?.();
      }
    }
    if (operation === "collectionAttachmentRead") {
      const body = args(input.args, ["datasetId", "tableId", "recordId", "fieldId", "fileId"]);
      const datasetId = id(body.datasetId),
        tableId = id(body.tableId),
        fieldId = id(body.fieldId),
        { recordId, fileId } = body;
      if (!isRecordId(recordId) || typeof fileId !== "string" || !FILE_ID.test(fileId))
        throw badRequest("Invalid Collection arguments.");
      const description = allowedDescription(datasetId);
      const table = description.tables.find((item) => item.tableId === tableId);
      const read = readOperation(description, tableId);
      const key = table?.primaryKeyFieldId;
      if (
        table?.fields.find((item) => item.fieldId === fieldId)?.type !== "attachment" ||
        !read?.fieldIds.includes(fieldId) ||
        !key ||
        !read.fieldIds.includes(key)
      )
        throw notFound();
      const release = admit(
        {
          dataset: JSON.stringify([workspaceId, datasetId]),
          participant: userId,
          owner: input.grant ? null : userId,
        },
        "app-file",
        Date.now(),
      );
      let streaming = false;
      try {
        const loaded = await host.dataReadFile(
          visibleAuth(datasetId),
          {
            workspaceId,
            datasetId,
            revision: description.revision,
            revisionSha256: description.revisionSha256,
            fileId,
            fieldId,
            operationId: read.operationId,
            input: { limit: 1, filters: [{ fieldId: key, value: recordId }] },
          },
          input.signal,
        );
        try {
          const fresh = await answers(datasetId);
          const freshRead = readOperation(fresh, tableId);
          if (
            fresh.revision !== description.revision ||
            fresh.revisionSha256 !== description.revisionSha256 ||
            freshRead?.operationId !== read.operationId ||
            !freshRead.fieldIds.includes(fieldId) ||
            fieldOf(fresh, tableId, fieldId)?.type !== "attachment"
          )
            throw notFound();
        } catch (error) {
          await loaded.bytes.return?.();
          throw error;
        }
        streaming = true;
        // The phone's sign-in and reach are checked again before each part leaves.
        return guardedStreamResponse(
          loaded.bytes,
          {
            "content-type": "application/octet-stream",
            "x-content-type-options": "nosniff",
            "cache-control": "private, no-store",
            "content-length": String(loaded.file.byteLength),
            "x-dohc-app-file": encodeURIComponent(JSON.stringify(loaded.file)),
            [DRAIN_TIMEOUT_HEADER]: "1",
          },
          {
            register: () => () => undefined,
            release,
            terminatedMessage: "Collection file access changed during stream",
            refresh: authorize,
            guard: loaded.permitted,
            signal: AbortSignal.any([input.signal, storage.unavailable]),
          },
        );
      } finally {
        if (!streaming) release();
      }
    }
    const byId = operation === "collectionRecordsById";
    if (byId && !input.spend) throw notFound();
    const body = byId
      ? args(input.args, ["datasetId", "tableId", "recordIds"])
      : args(
          input.args,
          ["datasetId", "tableId"],
          ["after", "recordId", "search", "sort", "filters"],
        );
    const datasetId = id(body.datasetId),
      tableId = id(body.tableId),
      after = cursor(body.after),
      recordId = body.recordId,
      recordIds = byId ? recordBatch(body.recordIds) : undefined,
      search = searchTerm(body.search);
    const parsed = CollectionTableView.shape.filters.optional().safeParse(body.filters);
    if (!parsed.success) throw badRequest("Invalid Collection arguments.");
    const filters = parsed.data;
    const order = CollectionTableView.shape.sort.unwrap().optional().safeParse(body.sort);
    if (!order.success) throw badRequest("Invalid Collection arguments.");
    const sort = order.data;
    const querying = search !== undefined || sort !== undefined || filters !== undefined;
    if (recordId !== undefined && (!isRecordId(recordId) || after || querying))
      throw badRequest("Invalid Collection arguments.");
    const description = allowedDescription(datasetId);
    const history = historyOf(datasetId);
    const table = description.tables.find((table) => table.tableId === tableId);
    if (!table) throw notFound();
    const read = readOperation(description, tableId);
    if (!read) return { status: "refused", reason: "no-read" };
    const targets: { relation: DescribedRelation; target: RelationTarget }[] = [];
    for (const { fieldId } of [...(filters ?? []), ...(sort ? [sort] : [])]) {
      const field = table.fields.find((f) => f.fieldId === fieldId);
      if (
        !field ||
        !read.fieldIds.includes(fieldId) ||
        field.type === "button" ||
        field.generated ||
        (fieldId === sort?.fieldId && !supportsDatasetSort(field))
      )
        throw badRequest("Invalid Collection arguments.");
      if (field.type === "relation") {
        const relation = field.relation;
        const target = relation && relationTarget(host, auth, workspaceId, description, relation);
        if (!relation || !target) throw badRequest("Invalid Collection arguments.");
        targets.push({ relation, target });
      }
    }
    const key = table.primaryKeyFieldId;
    if ((recordId !== undefined || recordIds) && (!key || !read.fieldIds.includes(key)))
      throw notFound();
    const invokeRead = async (opInput: AppBackendJson) =>
      (
        await host.invoke(auth, {
          workspaceId,
          datasetId,
          revision: description.revision,
          revisionSha256: description.revisionSha256,
          operationId: read.operationId,
          input: opInput,
          idempotencyKey: randomUUID(),
          signal: input.signal,
        })
      ).result;
    const lookUp = (value: string | number) =>
      invokeRead({ limit: 1, filters: [{ fieldId: key!, value }] });
    const relFields = table.fields.filter(
      (f): f is Exclude<DescribedField, { type: "button" }> & { relation: DescribedRelation } =>
        f.type === "relation" && f.relation !== undefined && read.fieldIds.includes(f.fieldId),
    );
    let unread: (string | number)[] | undefined;
    /**
     * Each record through the read a single one takes, one after another, as the host runs a Collection's work anyway.
     * One that isn't there, that the read refuses, or whose answer can't be shown is left out, and nothing says which.
     * `unread` are those it had no room, time or allowance for, or that the Collection stopped answering for. Each
     * request gets through at least one, or fails as a single read does, so asking again for those comes to an end.
     */
    const readBatch = async (ids: readonly (string | number)[]) => {
      const rows: AppBackendJson[] = [];
      const started = performance.now();
      let bytes = 0,
        keys = 0,
        failures = 0,
        failure: unknown,
        next = 0;
      for (; next < ids.length; next++) {
        if (next > 0) {
          if (performance.now() - started >= RECORD_BATCH_MS) break;
          if (next % RECORDS_PER_REQUEST === 0 && !input.spend!()) break;
        }
        const recordId = ids[next]!;
        let found: AppBackendJson;
        try {
          found = await lookUp(recordId);
        } catch (error) {
          input.signal.throwIfAborted();
          if (next > 0 && isListFailure(error)) break;
          if (
            isListFailure(error) ||
            (!isAppBackendRuntimeError(error) &&
              !isLimitError(error) &&
              !isDatasetWorkerFailure(error))
          )
            throw error;
          failure ??= error;
          failures++;
          continue;
        }
        if (!exactRecord(found, key!, recordId)) continue;
        const [row] = (found as { rows: [{ values: Record<string, AppBackendJson> }] }).rows;
        bytes += Buffer.byteLength(JSON.stringify(row));
        // More keys than one answer looks up on their own would leave out labels that a single read gives.
        for (const field of relFields)
          keys += relationKeys(field.relation, row.values[field.fieldId]).length;
        if (rows.length && (bytes > RECORD_BATCH_BYTES || keys > RELATION_KEY_FALLBACK_MAX)) break;
        rows.push(row);
      }
      if (failures === ids.length) throw failure;
      unread = ids.slice(next);
      return { rows, nextCursor: null };
    };
    let result: AppBackendJson;
    try {
      result = recordIds
        ? await readBatch(recordIds)
        : await (recordId !== undefined
            ? lookUp(recordId as string | number)
            : invokeRead({
                limit: PHONE_COLLECTION_PAGE,
                ...(after ? { after } : {}),
                ...(search ? { search } : {}),
                ...(sort ? { sort } : {}),
                ...(filters?.length ? { filters } : {}),
              }));
    } catch (error) {
      if (querying && isAppBackendRuntimeError(error) && error.refusal.code === "invalid_input") {
        const fresh = await answers(datasetId);
        if (!readOperation(fresh, tableId)) return { status: "refused", reason: "no-read" };
        return { status: "refused", reason: "unsupported-query" };
      }
      throw error;
    }
    const page = readRows(result, PHONE_COLLECTION_PAGE);
    const relGroups = new Map<
      string,
      {
        relation: DescribedRelation;
        fieldIds: string[];
        wanted: Map<string, string | number>;
        /** In a batch, keys whose label couldn't be looked up, and those it stopped before. */
        lost: Set<string>;
        untried: Set<string>;
      }
    >();
    const groupKey = ({ datasetId, tableId, fieldId }: DescribedRelation) =>
      `${datasetId}\0${tableId}\0${fieldId}`;
    for (const row of page.rows) {
      if (!row || typeof row !== "object" || Array.isArray(row)) continue;
      const values = row.values;
      if (!values || typeof values !== "object" || Array.isArray(values)) continue;
      for (const field of relFields) {
        const keys = relationKeys(field.relation, values[field.fieldId]);
        if (!keys.length) continue;
        const gk = groupKey(field.relation);
        const group = relGroups.get(gk) ?? {
          relation: field.relation,
          fieldIds: [] as string[],
          wanted: new Map<string, string | number>(),
          lost: new Set<string>(),
          untried: new Set<string>(),
        };
        relGroups.set(gk, group);
        if (!group.fieldIds.includes(field.fieldId)) group.fieldIds.push(field.fieldId);
        for (const item of keys) group.wanted.set(JSON.stringify(item), item);
      }
    }
    const resolved: Array<{
      relation: DescribedRelation;
      target: RelationTarget;
      fieldIds: string[];
      labels: Record<string, string>;
    }> = [];
    // The worker failure that ended a batch's label lookups. Another could outlast the phone's wait for the answer.
    let labelFailure: unknown;
    for (const group of relGroups.values()) {
      const target = relationTarget(host, auth, workspaceId, description, group.relation);
      if (!target) continue;
      if (labelFailure) {
        for (const encoded of group.wanted.keys()) group.untried.add(encoded);
        continue;
      }
      const labels: Record<string, string> = {};
      const collect = (raw: AppBackendJson) => {
        if (!raw || typeof raw !== "object" || Array.isArray(raw) || !Array.isArray(raw.rows))
          return null;
        for (const row of raw.rows) {
          const opt = relationOption(row, target.fieldId, target.labelFieldId);
          if (opt && group.wanted.has(JSON.stringify(opt.value)))
            labels[JSON.stringify(opt.value)] = opt.label;
        }
        return raw.nextCursor ?? null;
      };
      const tryTarget = async (opInput: AppBackendJson) => {
        try {
          return {
            ok: true as const,
            result: (await invokeTarget(datasetId, target, opInput)).result,
          };
        } catch (error) {
          if (input.signal.aborted) throw error;
          if (error instanceof RelayError && error.code === "not_found")
            return { ok: false as const, code: "not_found" };
          if (isAppBackendRuntimeError(error))
            return { ok: false as const, code: error.refusal.code };
          if (error instanceof DatasetHostError) return { ok: false as const, code: error.code };
          if (
            !recordIds ||
            !(
              isLimitError(error) ||
              isDatasetWorkerFailure(error) ||
              isDatasetReopenWaitError(error)
            )
          )
            throw error;
          labelFailure = error;
          return { ok: false as const, code: "failed" };
        }
      };
      let pageLimit = RELATION_LABEL_LIMIT;
      let first = await tryTarget({ limit: pageLimit });
      if (!first.ok && first.code === "invalid_input") {
        pageLimit = PHONE_COLLECTION_PAGE;
        first = await tryTarget({ limit: pageLimit });
      }
      let nextCursor = first.ok ? collect(first.result) : null;
      let hasMore = first.ok ? nextCursor !== null : first.code === "resource_limit";
      const seenCursors = new Set<string>();
      for (
        let p = 1;
        p < RELATION_LABEL_PAGES &&
        nextCursor !== null &&
        Object.keys(labels).length < group.wanted.size;
        p++
      ) {
        const ck = JSON.stringify(nextCursor);
        if (seenCursors.has(ck)) break;
        seenCursors.add(ck);
        const more = await tryTarget({ limit: pageLimit, after: nextCursor });
        if (!more.ok) {
          hasMore = more.code === "resource_limit";
          break;
        }
        nextCursor = collect(more.result);
        hasMore = nextCursor !== null;
      }
      if (labelFailure)
        for (const encoded of group.wanted.keys())
          if (!Object.hasOwn(labels, encoded)) group.lost.add(encoded);
      if (hasMore && Object.keys(labels).length < group.wanted.size) {
        const missing = [...group.wanted.entries()]
          .filter(([encoded]) => !Object.hasOwn(labels, encoded))
          .slice(0, RELATION_KEY_FALLBACK_MAX);
        // A batch goes one key at a time, so a failure is one key's and ends the lookups.
        const together = recordIds ? 1 : RELATION_KEY_BATCH;
        for (let i = 0; i < missing.length; i += together) {
          const batch = await Promise.all(
            missing
              .slice(i, i + together)
              .map(([, item]) =>
                tryTarget({ limit: 1, filters: [{ fieldId: target.fieldId, value: item }] }),
              ),
          );
          let failed = false;
          for (const single of batch) {
            if (single.ok) collect(single.result);
            else failed = true;
          }
          if (labelFailure) {
            group.lost.add(missing[i]![0]);
            for (const [encoded] of missing.slice(i + 1)) group.untried.add(encoded);
            break;
          }
          // One record's bad key doesn't cost the rest of a batch their labels.
          if (failed && !recordIds) break;
        }
      }
      if (Object.keys(labels).length > 0)
        resolved.push({ relation: group.relation, target, fieldIds: group.fieldIds, labels });
    }
    if (labelFailure) {
      // Only the records that need a lost label go, as one read alone fails. Those that need an untried one are asked
      // for again. At least one is lost, so that comes to an end.
      const linked = (row: AppBackendJson) => {
        const { values } = row as { values: Record<string, AppBackendJson> };
        return relFields.flatMap((field) => {
          const group = relGroups.get(groupKey(field.relation))!;
          return relationKeys(field.relation, values[field.fieldId]).map((item) => ({
            group,
            encoded: JSON.stringify(item),
          }));
        });
      };
      const needs = (row: AppBackendJson, which: "lost" | "untried") =>
        linked(row).some(({ group, encoded }) => group[which].has(encoded));
      const left = page.rows.filter((row) => !needs(row, "lost"));
      page.rows = left.filter((row) => !needs(row, "untried"));
      unread = [
        ...left
          .filter((row) => needs(row, "untried"))
          .map((row) => (row as { id: string | number }).id),
        ...unread!,
      ];
      if (!page.rows.length && !unread.length) throw labelFailure;
      const shown = page.rows.flatMap(linked);
      for (const { relation, labels } of resolved)
        for (const encoded of Object.keys(labels))
          if (!shown.some((link) => link.group.relation === relation && link.encoded === encoded))
            delete labels[encoded];
    }
    const attachments = table.fields.filter((field) => field.type === "attachment");
    const fileIds = new Set<string>();
    for (const row of page.rows) {
      if (!row || typeof row !== "object" || Array.isArray(row)) continue;
      const values = row.values;
      if (!values || typeof values !== "object" || Array.isArray(values)) continue;
      for (const field of attachments) {
        const value = values[field.fieldId];
        if (typeof value === "string" && FILE_ID.test(value)) fileIds.add(value);
      }
    }
    const fresh = await answers(datasetId);
    const freshTable = fresh.tables.find((t) => t.tableId === tableId);
    const freshRead = readOperation(fresh, tableId);
    if (!freshTable) throw notFound();
    if (!freshRead) return { status: "refused", reason: "no-read" };
    if (
      fresh.revision !== description.revision ||
      fresh.revisionSha256 !== description.revisionSha256 ||
      freshRead.operationId !== read.operationId ||
      !read.fieldIds.every((fid) => freshRead.fieldIds.includes(fid)) ||
      // A history never comes back, so the same one before and after is the one these rows came from.
      historyOf(datasetId) !== history
    )
      throw notFound();
    for (const { relation, target } of targets)
      if (!isDeepStrictEqual(relationTarget(host, auth, workspaceId, fresh, relation), target))
        throw notFound();
    const relations: Record<string, Record<string, string>> = {};
    for (const group of resolved) {
      if (
        !isDeepStrictEqual(
          relationTarget(host, auth, workspaceId, fresh, group.relation),
          group.target,
        )
      )
        continue;
      for (const fieldId of group.fieldIds) {
        if (!freshRead.fieldIds.includes(fieldId)) continue;
        const f = freshTable.fields.find((item) => item.fieldId === fieldId);
        if (
          f?.type === "relation" &&
          f.relation &&
          f.relation.datasetId === group.relation.datasetId &&
          f.relation.tableId === group.relation.tableId &&
          f.relation.fieldId === group.relation.fieldId
        )
          relations[fieldId] = group.labels;
      }
    }
    return {
      status: "ready",
      history,
      rows: page.rows,
      nextCursor: page.nextCursor,
      ...(unread ? { unread } : {}),
      files: fileNames(workspaceId, datasetId, fileIds),
      relations,
    };
  }

  return {
    canvasTable(
      userId: string,
      workspaceId: string,
      datasetId: string,
      tableId: string,
      recordId?: string | number,
    ) {
      if (!options.host) return null;
      try {
        const description = describe(
          options.host,
          { kind: "named", workspaceId, userId },
          workspaceId,
          datasetId,
        );
        const read = readOperation(description, tableId);
        const table = description.tables.find((table) => table.tableId === tableId);
        if (!table || !read) return null;
        // The phone's own read must support a lookup by key, even if another operation can read it.
        if (
          recordId !== undefined &&
          (!table.primaryKeyFieldId || !read.fieldIds.includes(table.primaryKeyFieldId))
        )
          return null;
        return table.name;
      } catch (error) {
        if (error instanceof RelayError || error instanceof DatasetHostError) return null;
        throw error;
      }
    },

    /** One Collection operation, answered as the dataset routes answer the host's refusals. */
    async respond(input: Parameters<typeof run>[0]): Promise<Response> {
      try {
        if (input.operation === "collectionDelete") {
          const deletion: DeleteCheck = {};
          const authorize = async () => {
            try {
              await input.authorize();
            } catch (error) {
              if (input.caller.clientKind === "phone" && error instanceof UnauthorizedError)
                deletion.signedOut ??= error;
              deletion.denied = true;
              throw error;
            }
          };
          const outcome = await run({ ...input, authorize }, deletion).then(
            (answer) => ({ answer }),
            (error: unknown) => ({ error }),
          );
          // A final permission check also covers replay, guard exceptions and early refusals.
          // Nothing awaits between the fresh synchronous checks and the answer.
          if (deletion.finish) {
            try {
              await authorize();
              if (deletion.finish()) deletion.changed = true;
            } catch {
              deletion.denied = true;
            }
            if (deletion.signedOut) throw deletion.signedOut;
            if (deletion.denied) throw notFound();
            if (
              "error" in outcome &&
              (outcome.error instanceof UnauthorizedError ||
                (outcome.error instanceof RelayError && outcome.error.code === "not_found") ||
                (outcome.error instanceof DatasetHostError &&
                  outcome.error.code === "not_authorized"))
            )
              throw notFound();
            if (deletion.changed)
              return jsonResponse({ ok: true, result: { historyChanged: true } });
          }
          if ("error" in outcome) throw outcome.error;
          return jsonResponse({ ok: true, result: outcome.answer });
        }
        const answer = await run(input);
        return answer instanceof Response ? answer : jsonResponse({ ok: true, result: answer });
      } catch (error) {
        if (isDatasetReopenWaitError(error) || isDatasetWorkerFailure(error))
          return jsonResponse(
            error.storageFull
              ? { ok: false, error: error.storageFull, code: DATASET_STORAGE_FULL }
              : { ok: false, error: RELAY_ERROR_MESSAGES.server_busy, code: "server_busy" },
            503,
            error.retryAfterMs
              ? { "retry-after": String(Math.ceil(error.retryAfterMs / 1000)) }
              : {},
          );
        if (
          error instanceof AppBackendLimitError ||
          (error instanceof Error && error.name === "AppBackendLimitError")
        )
          throw relayError("payload_too_large", error.message);
        if (isAppBackendRuntimeError(error)) throw relayError("conflict");
        if (error instanceof JournalError)
          throw relayError(error.code === "invalid" ? "bad_request" : "conflict");
        if (error instanceof DatasetHostError)
          throw relayError(
            error.code === "not_authorized"
              ? "not_found"
              : error.code === "invalid"
                ? "bad_request"
                : "conflict",
          );
        throw error;
      }
    },
  };
}

export type PhoneCollections = ReturnType<typeof createPhoneCollections>;
