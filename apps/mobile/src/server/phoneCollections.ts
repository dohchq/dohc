import type { WorkCard } from "@dohc/workspace-contracts/canvas";
import {
  readDeleteAnswer,
  supportsDeleteHistory,
} from "@dohc/workspace-contracts/collection-delete";
import type { DatasetColumnFieldType } from "@dohc/security-contract/dataset";
import { CollectionListItem, PHONE_READS } from "@dohc/workspace-contracts/phone-reads";
import {
  count,
  accountOperations,
  each,
  isFields,
  okAnswer,
  parse,
  segment,
  text,
  type Model,
} from "./api";
import { ServerError, type ServerClient, type UploadSource } from "./client";

/** A read tied to the sign-in, independent of whether the list is still open. */
export async function savedCreate(
  client: ServerClient,
  target: { workspaceId: string } | { listsPath: string },
  { datasetId, tableId, idempotencyKey }: RecordCreate,
): Promise<boolean | null> {
  const args = { datasetId, tableId, idempotencyKey };
  const operation = "collectionSaved";
  // Streamed bodies normally have a separate timeout after headers. Bound the entire check.
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), 5000);
  try {
    return await client.send(
      "POST",
      "workspaceId" in target
        ? `/sync/${segment(target.workspaceId)}/ops/${operation}`
        : target.listsPath,
      (body) => {
        const result = okAnswer(body)?.result;
        return isFields(result) && typeof result.saved === "boolean" ? result.saved : null;
      },
      "workspaceId" in target ? args : { operation, args },
      { signal: controller.signal },
    );
  } catch (error) {
    // A server predating this read doesn't know the route.
    return error instanceof ServerError && error.problem === "not-found" ? false : null;
  } finally {
    clearTimeout(deadline);
  }
}

// The account operations for a workspace's transactional Collections (the relay's phoneCollections.ts): reads, a
// change to one field of a record, and a new record or a deletion.

export type WidgetView = NonNullable<Model<typeof WorkCard>["view"]>;

export interface CollectionRelation {
  readonly many: boolean;
}

export interface CollectionField {
  readonly fieldId: string;
  readonly name: string;
  readonly type: DatasetColumnFieldType;
  /** A select's or a multi-select's choices, in order; empty for any other type. */
  readonly options: readonly string[];
  readonly relation?: CollectionRelation;
  readonly editable: boolean;
  readonly reversible: boolean;
}

export interface CreateCollectionField {
  readonly fieldId: string;
  readonly name: string;
  readonly type: DatasetColumnFieldType;
  readonly required: boolean;
  readonly default?: RecordValue;
  readonly options: readonly string[];
  readonly relation?: CollectionRelation;
}

export interface CollectionTable {
  readonly tableId: string;
  readonly name: string;
  /** The field that names a record, or null when it's one the phone doesn't show. */
  readonly primaryFieldId: string | null;
  readonly fields: readonly CollectionField[];
  readonly createFields: readonly CreateCollectionField[];
  readonly canRead: boolean;
  /** Older servers and shared lists make no promise that a record can be pinned. */
  readonly canPlaceRecords?: boolean;
  readonly canCreate: boolean;
  readonly canDelete: boolean;
}

export const PhoneCollection = CollectionListItem;
export type PhoneCollection = Model<typeof PhoneCollection>;

/** The rules a description is of. A change names them, and a retry names the same. */
export interface RulesStamp {
  readonly revision: number;
  readonly revisionSha256: string;
}

/**
 * Which history of a list's records an answer is of, or a change was made in. Restoring the list starts another. Absent
 * from a server that doesn't name one.
 */
export interface HistoryStamp {
  readonly history?: string;
}

export interface CollectionDescription extends PhoneCollection, RulesStamp, HistoryStamp {
  readonly supportsDeleteHistory: boolean;
  /** Its records can be read several at once by ID. Absent from an older server and a shared list. */
  readonly readsRecordsById?: true;
  readonly tables: readonly CollectionTable[];
}

export type RecordValue =
  | null
  | boolean
  | number
  | string
  | readonly RecordValue[]
  | { readonly [key: string]: RecordValue };

export type RecordId = string | number;

export interface CollectionRecord {
  readonly id: RecordId;
  /** What a change to it must name, or null when the read gave none, so the phone can't change it. */
  readonly version: number | null;
  readonly values: Readonly<Record<string, RecordValue>>;
}

export interface FieldChange extends RulesStamp, HistoryStamp {
  readonly datasetId: string;
  readonly tableId: string;
  readonly recordId: RecordId;
  readonly fieldId: string;
  readonly value: RecordValue;
  readonly expectedVersion: number;
  /** A random UUID, the same on every try. */
  readonly idempotencyKey: string;
}

export interface RecordCreate extends RulesStamp, HistoryStamp {
  readonly datasetId: string;
  readonly tableId: string;
  readonly idempotencyKey: string;
  readonly values?: Readonly<Record<string, RecordValue>>;
}

export interface RecordDelete extends Omit<RecordCreate, "values" | "history"> {
  readonly history: string;
  readonly recordId: RecordId;
  readonly expectedVersion: number;
}

export interface AttachmentUpload extends RulesStamp {
  readonly datasetId: string;
  readonly tableId: string;
  readonly fieldId: string;
  readonly idempotencyKey: string;
  readonly name: string;
  readonly contentType: string;
  readonly byteLength: number;
  /** Sent from disk as the body. */
  readonly file: UploadSource;
}

export interface UploadedAttachment {
  readonly fileId: string;
  readonly name: string;
  readonly contentType: string;
  readonly byteLength: number;
  readonly sha256: string;
}

export type UploadAnswer =
  | { readonly kind: "uploaded"; readonly file: UploadedAttachment; readonly replayed: boolean }
  | WriteRefusal;

export interface RecordSort {
  readonly fieldId: string;
  readonly direction: "asc" | "desc";
}

export interface RelationOption {
  readonly value: RecordId;
  readonly label: string;
}

export type RelationLabels = Readonly<Record<string, Readonly<Record<string, string>>>>;

export interface RelationOptionsPage {
  readonly options: readonly RelationOption[];
  readonly next: RecordCursor | null;
  readonly searchUnsupported: boolean;
}

/** Why a write didn't save. */
export type WriteRefusal =
  /** The Collection's operation refused it, as `stale_record` for a record changed since the phone read it. */
  | { readonly kind: "refused"; readonly code: string; readonly message: string }
  /** It named rules the Collection has replaced, so it never ran. */
  | { readonly kind: "rulesChanged" };

/** The change named a history the list no longer has, so the server didn't run it, or can't say whether it stands. */
export type HistoryChanged = { readonly kind: "historyChanged" };

export type ChangeAnswer =
  /** `priorValue` is absent when the edit gave none, so nothing can undo it. */
  | {
      readonly kind: "saved";
      readonly version: number;
      readonly priorValue?: RecordValue;
    }
  | WriteRefusal;

/** The new record's ID, which the phone reads the record by. */
export type CreateAnswer = { readonly kind: "saved"; readonly id: RecordId } | WriteRefusal;
export { readDeleteAnswer, type DeleteAnswer } from "@dohc/workspace-contracts/collection-delete";

/** Where the next page starts: the last record's ID and its sort value, as the read gave them. */
export interface RecordCursor {
  readonly id: RecordId;
  readonly value: RecordValue;
}

export type RecordPage =
  | {
      readonly status: "ready";
      readonly history?: string;
      readonly rows: readonly CollectionRecord[];
      readonly next: RecordCursor | null;
      readonly files: Readonly<Record<string, string>>;
      readonly relations: RelationLabels;
    }
  | { readonly status: "refused" }
  | { readonly status: "unsupported-query" };

const TYPES: ReadonlySet<string> = new Set<DatasetColumnFieldType>([
  "text",
  "number",
  "checkbox",
  "date",
  "select",
  "multi-select",
  "url",
  "relation",
  "attachment",
]);
const PAGE = 50;
/** A list read gives up past this many pages, as failed. */
const LIST_PAGES = 200;

const recordId = (value: unknown): value is RecordId =>
  text(value, 1024) || (typeof value === "number" && Number.isSafeInteger(value));

function readBaseField(item: unknown) {
  if (
    !isFields(item) ||
    !text(item.fieldId, 64) ||
    !text(item.name, 1024) ||
    typeof item.type !== "string" ||
    !TYPES.has(item.type)
  )
    return null;
  const type = item.type as DatasetColumnFieldType;
  const choices = type === "select" || type === "multi-select";
  const options = choices ? each(item.options, (option) => (text(option) ? option : null)) : [];
  if (!options) return null;
  let relation: CollectionRelation | undefined;
  if (type === "relation" && item.relation !== undefined) {
    if (!isFields(item.relation) || typeof item.relation.many !== "boolean") return null;
    relation = { many: item.relation.many };
  }
  return {
    fieldId: item.fieldId,
    name: item.name,
    type,
    options,
    ...(relation ? { relation } : {}),
  };
}

function readField(item: unknown): CollectionField | null {
  const base = readBaseField(item);
  if (
    !base ||
    !isFields(item) ||
    typeof item.editable !== "boolean" ||
    typeof item.reversible !== "boolean"
  )
    return null;
  return { ...base, editable: item.editable, reversible: item.editable && item.reversible };
}

function readCreateField(item: unknown): CreateCollectionField | null {
  const base = readBaseField(item);
  if (!base || !isFields(item) || typeof item.required !== "boolean") return null;
  if (base.type === "relation" && !base.relation) return null;
  return {
    ...base,
    required: item.required,
    ...(Object.hasOwn(item, "default") ? { default: item.default as RecordValue } : {}),
  };
}

function readTable(item: unknown): CollectionTable | null {
  if (
    !isFields(item) ||
    !text(item.tableId, 64) ||
    !text(item.name, 1024) ||
    typeof item.canRead !== "boolean" ||
    typeof item.canCreate !== "boolean" ||
    typeof item.canDelete !== "boolean"
  )
    return null;
  const fields = each(item.fields, readField);
  const createFields = each(item.createFields, readCreateField);
  const primary = item.primaryFieldId;
  if (
    !fields ||
    !createFields ||
    (primary !== null && !fields.some((field) => field.fieldId === primary))
  )
    return null;
  return {
    tableId: item.tableId,
    name: item.name,
    primaryFieldId: primary as string | null,
    fields,
    createFields,
    canRead: item.canRead,
    ...(item.canPlaceRecords === true ? { canPlaceRecords: true } : {}),
    canCreate: item.canCreate,
    canDelete: item.canDelete,
  };
}

/** The history an answer names: `{}` when it names none, or null when what it names isn't one. */
const readHistory = ({ history }: Readonly<Record<string, unknown>>): HistoryStamp | null =>
  history === undefined
    ? {}
    : text(history, 64) && /^[0-9a-f]{64}$/.test(history)
      ? { history }
      : null;

export function readDescription(result: unknown, datasetId: string): CollectionDescription | null {
  const collection = parse(PhoneCollection, result);
  if (!collection || !isFields(result) || collection.datasetId !== datasetId) return null;
  const tables = each(result.tables, readTable);
  const { revision, revisionSha256 } = result;
  const history = readHistory(result);
  return tables &&
    history &&
    count(revision, 1) &&
    text(revisionSha256, 64) &&
    /^[0-9a-f]{64}$/.test(revisionSha256)
    ? {
        ...collection,
        ...history,
        revision,
        revisionSha256,
        tables,
        supportsDeleteHistory: supportsDeleteHistory(result),
        ...(result.readsRecordsById === true ? { readsRecordsById: true as const } : {}),
      }
    : null;
}

/** A write's answer: its refusal, or what `readSaved` makes of what it saved. */
function readWrite<T>(
  result: unknown,
  readSaved: (
    saved: Readonly<Record<string, unknown>>,
    result: Readonly<Record<string, unknown>>,
  ) => T | null,
  key: "file" | "saved" = "saved",
): T | WriteRefusal | null {
  if (!isFields(result)) return null;
  const { refused } = result;
  const saved = result[key];
  if (result.rulesChanged === true) return { kind: "rulesChanged" };
  if (isFields(refused))
    return text(refused.code, 64) && text(refused.message, 1024)
      ? { kind: "refused", code: refused.code, message: refused.message }
      : null;
  return isFields(saved) ? readSaved(saved, result) : null;
}

const readHistoryChanged = (result: unknown): HistoryChanged | null =>
  isFields(result) && result.historyChanged === true ? { kind: "historyChanged" } : null;

export const readChangeAnswer = (result: unknown): ChangeAnswer | null =>
  readWrite(result, (saved) =>
    count(saved.version, 1)
      ? {
          kind: "saved" as const,
          version: saved.version,
          ...(Object.hasOwn(saved, "priorValue")
            ? { priorValue: saved.priorValue as RecordValue }
            : {}),
        }
      : null,
  );

export const readCreateAnswer = (result: unknown): CreateAnswer | null =>
  readWrite(result, (saved) =>
    recordId(saved.id) && count(saved.version, 1) ? { kind: "saved" as const, id: saved.id } : null,
  );

export function readUploadAnswer(result: unknown): UploadAnswer | null {
  return readWrite(
    result,
    (f, result) => {
      if (
        !text(f.fileId, 128) ||
        !text(f.name, 255) ||
        !text(f.contentType, 127) ||
        !count(f.byteLength, 1) ||
        !text(f.sha256, 64) ||
        typeof result.replayed !== "boolean"
      )
        return null;
      return {
        kind: "uploaded" as const,
        file: {
          fileId: f.fileId,
          name: f.name,
          contentType: f.contentType,
          byteLength: f.byteLength,
          sha256: f.sha256,
        },
        replayed: result.replayed,
      };
    },
    "file",
  );
}

const readCursor = (cursor: unknown): RecordCursor | null | undefined =>
  cursor === null
    ? null
    : isFields(cursor) && recordId(cursor.id) && Object.hasOwn(cursor, "value")
      ? { id: cursor.id, value: cursor.value as RecordValue }
      : undefined;

function readRelationLabels(value: unknown): RelationLabels | null {
  if (!isFields(value)) return null;
  const out: Record<string, Record<string, string>> = {};
  for (const [fieldId, entries] of Object.entries(value)) {
    if (!text(fieldId, 64) || !isFields(entries)) return null;
    const map: Record<string, string> = {};
    for (const [key, label] of Object.entries(entries)) if (text(label, 2000)) map[key] = label;
    out[fieldId] = map;
  }
  return out;
}

/** A page of a table's records, each keeping only the fields the table describes. */
export function readPage(result: unknown, table: CollectionTable): RecordPage | null {
  if (!isFields(result)) return null;
  if (result.status === "refused")
    return result.reason === "no-read"
      ? { status: "refused" }
      : result.reason === "unsupported-query"
        ? { status: "unsupported-query" }
        : null;
  if (
    result.status !== "ready" ||
    !Array.isArray(result.rows) ||
    result.rows.length > PAGE ||
    !isFields(result.files)
  )
    return null;
  const seen = new Set<string>();
  const rows = each(result.rows, (row): CollectionRecord | null => {
    if (!isFields(row) || !recordId(row.id) || !isFields(row.values)) return null;
    const key = JSON.stringify(row.id);
    if (seen.has(key)) return null;
    seen.add(key);
    const values: Record<string, RecordValue> = {};
    for (const field of table.fields)
      if (Object.hasOwn(row.values, field.fieldId))
        values[field.fieldId] = row.values[field.fieldId] as RecordValue;
    return { id: row.id, version: count(row.version, 1) ? row.version : null, values };
  });
  const next = readCursor(result.nextCursor);
  const files: Record<string, string> = {};
  for (const [fileId, name] of Object.entries(result.files))
    if (text(name, 1024)) files[fileId] = name;
  const relations = readRelationLabels(result.relations);
  const history = readHistory(result);
  return rows && next !== undefined && relations && history
    ? { status: "ready", ...history, rows, next, files, relations }
    : null;
}

export const isRelationKey = (value: unknown): value is RecordId =>
  text(value, 1024) || (typeof value === "number" && Number.isFinite(value));

export function readRelationOptions(result: unknown): RelationOptionsPage | null {
  if (!isFields(result) || !Array.isArray(result.options) || result.options.length > PAGE)
    return null;
  const seen = new Set<string>();
  const options = each(result.options, (item): RelationOption | null => {
    if (!isFields(item) || !isRelationKey(item.value) || !text(item.label, 2000)) return null;
    const key = JSON.stringify(item.value);
    if (seen.has(key)) return null;
    seen.add(key);
    return { value: item.value, label: item.label };
  });
  const next = readCursor(result.nextCursor);
  if (
    !options ||
    next === undefined ||
    (result.searchUnsupported !== undefined && typeof result.searchUnsupported !== "boolean")
  )
    return null;
  return { options, next, searchUnsupported: result.searchUnsupported === true };
}

/** One workspace's Collection reads, for one sign-in's client. Each request ends when `signal` aborts. */
export function collectionOperations(
  client: ServerClient,
  workspaceId: string,
  signal: AbortSignal,
) {
  const { run, all } = accountOperations(client, workspaceId, signal);
  return {
    list: async (): Promise<readonly PhoneCollection[]> =>
      (await all("collections", LIST_PAGES, PHONE_READS.collections)).flatMap(
        (page) => page.collections,
      ),

    describe: (datasetId: string) =>
      run("collection", { datasetId }, (result) => readDescription(result, datasetId)),

    records: (
      datasetId: string,
      table: CollectionTable,
      after: RecordCursor | null,
      query?: Pick<WidgetView, "search" | "sort" | "filters">,
    ) =>
      run(
        "collectionRecords",
        {
          datasetId,
          tableId: table.tableId,
          ...(after ? { after } : {}),
          ...(query?.search ? { search: query.search } : {}),
          ...(query?.sort ? { sort: query.sort } : {}),
          ...(query?.filters?.length ? { filters: query.filters } : {}),
        },
        (result) => readPage(result, table),
      ),

    /** One record, read again by its key, with its files' names and relation labels, or null when it is gone. */
    record: (datasetId: string, table: CollectionTable, id: RecordId) =>
      run(
        "collectionRecords",
        { datasetId, tableId: table.tableId, recordId: id },
        (
          result,
        ): {
          record: CollectionRecord | null;
          files: Readonly<Record<string, string>>;
          relations: RelationLabels;
          history?: string;
        } | null => {
          const page = readPage(result, table);
          if (page?.status === "refused") throw new ServerError("refused");
          if (page?.status !== "ready" || page.rows.length > 1) return null;
          const record = page.rows[0];
          if (record && record.id !== id) return null;
          return {
            record: record ?? null,
            files: page.files,
            relations: page.relations,
            ...(page.history ? { history: page.history } : {}),
          };
        },
      ),

    /**
     * Several of a table's records by their keys, at most `PHONE_RECORD_BATCH`. One missing from both `records` and
     * `unread` is gone, or can't be read. The server didn't get to `unread`.
     */
    recordsById: (datasetId: string, table: CollectionTable, ids: readonly RecordId[]) =>
      run(
        "collectionRecordsById",
        { datasetId, tableId: table.tableId, recordIds: ids },
        (result) => {
          const page = readPage(result, table);
          if (page?.status === "refused") throw new ServerError("refused");
          const unread = isFields(result)
            ? each(result.unread, (id) => (recordId(id) ? id : null))
            : null;
          if (page?.status !== "ready" || !unread) return null;
          return {
            records: new Map(page.rows.map((row) => [row.id, row])),
            unread: new Set(unread),
            files: page.files,
            relations: page.relations,
            ...(page.history ? { history: page.history } : {}),
          };
        },
      ),

    relationOptions: (
      datasetId: string,
      tableId: string,
      fieldId: string,
      search: string,
      after: RecordCursor | null,
      requestSignal?: AbortSignal,
    ) =>
      run(
        "collectionRelationOptions",
        { datasetId, tableId, fieldId, ...(search ? { search } : {}), ...(after ? { after } : {}) },
        readRelationOptions,
        requestSignal ? AbortSignal.any([signal, requestSignal]) : signal,
      ),

    change: (change: FieldChange) =>
      run(
        "collectionEdit",
        change,
        (result): ChangeAnswer | HistoryChanged | null =>
          readHistoryChanged(result) ?? readChangeAnswer(result),
      ),

    create: (create: RecordCreate) =>
      run(
        "collectionCreate",
        create,
        (result): CreateAnswer | HistoryChanged | null =>
          readHistoryChanged(result) ?? readCreateAnswer(result),
      ),

    remove: (remove: RecordDelete) => run("collectionDelete", remove, readDeleteAnswer),

    uploadAttachment: ({ file, ...meta }: AttachmentUpload, requestSignal?: AbortSignal) =>
      client.uploadFile(
        `/sync/${segment(workspaceId)}/ops/collectionAttachmentUpload`,
        (body) => {
          const answer = okAnswer(body);
          return answer ? readUploadAnswer(answer.result) : null;
        },
        file,
        {
          "content-type": "application/octet-stream",
          "x-dohc-app-meta": encodeURIComponent(JSON.stringify(meta)),
        },
        {
          signal: requestSignal ? AbortSignal.any([signal, requestSignal]) : signal,
          // As the server waits, a minute and the file at 128 KiB/s, and 15 s more, since its clock starts later.
          timeoutMs: 75_000 + Math.ceil(meta.byteLength / 131.072),
        },
      ),
  };
}
