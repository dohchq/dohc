import { parseAppBackendJson, type AppBackendJson } from "@dohc/security-contract/app-backend";
import {
  datasetColumnFields,
  isDatasetDate,
  isDatasetWebAddress,
  type DatasetColumnField,
  type DatasetDescription,
  type DatasetOperation,
} from "@dohc/security-contract/dataset";
import type { CollectionValue } from "@dohc/workspace-contracts";

export type TransactionalField = Omit<DatasetColumnField, "sqlColumn">;
/** The grid, Library and field review use the same read. A second operation has its own field list. */
export function tableRead(operations: readonly DatasetOperation[], tableId: string) {
  return operations.find(
    (operation) => operation.tableId === tableId && operation.kind === "read" && operation.readOnly,
  );
}
export function isFormCreate(operation: DatasetOperation): boolean {
  return (
    operation.kind === "create" &&
    operation.access === "link" &&
    !operation.readOnly &&
    operation.rowStamp?.value !== "caller.id"
  );
}
export function isGeneratedRecordIdField(field: TransactionalField): boolean {
  return field.generated === "record-id";
}
export interface TransactionalDatasetDescription {
  datasetId: string;
  name: string;
  revision: number;
  revisionSha256: string;
  tables: Array<{
    tableId: string;
    name: string;
    primaryKeyFieldId?: string;
    fields: TransactionalField[];
  }>;
  operations: DatasetOperation[];
}
/** The description's column fields, which the table reads and writes. */
export function transactionalDescription(
  description: DatasetDescription,
): TransactionalDatasetDescription {
  return {
    datasetId: description.datasetId,
    name: description.name,
    revision: description.revision,
    revisionSha256: description.revisionSha256,
    tables: description.tables.map((table) => ({
      tableId: table.tableId,
      name: table.name,
      primaryKeyFieldId: table.primaryKeyFieldId,
      fields: datasetColumnFields(table),
    })),
    operations: description.operations,
  };
}
export interface TransactionalRow {
  id: string | number;
  version: number;
  values: Record<string, AppBackendJson>;
}
export interface TransactionalCursor {
  id: string | number;
  value: AppBackendJson;
}
export interface TransactionalPage {
  /** Cleared when the page combines records from different reads. */
  snapshotDigest?: string;
  rows: TransactionalRow[];
  nextCursor: TransactionalCursor | null;
}

export function object(value: AppBackendJson): Record<string, AppBackendJson> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("The Collection returned an invalid result.");
  return value;
}
function isRecordKey(value: unknown): value is string | number {
  return (
    (typeof value === "string" && value.length > 0 && value.length <= 1024) ||
    (typeof value === "number" && Number.isSafeInteger(value))
  );
}
function key(value: AppBackendJson | undefined): string | number {
  if (isRecordKey(value)) return value;
  throw new Error("The Collection returned an invalid record ID.");
}
export function parsePage(
  value: unknown,
  allowedFields: readonly string[],
  maxRows = 50,
): TransactionalPage {
  const result = object(parseAppBackendJson(value));
  if (
    !Array.isArray(result.rows) ||
    result.rows.length > maxRows ||
    !Object.hasOwn(result, "nextCursor")
  )
    throw new Error("The Collection returned an invalid page.");
  const ids = new Set<string>();
  const rows = result.rows.map((value) => {
    const row = object(value);
    const id = key(row.id);
    const encoded = JSON.stringify(id);
    if (
      ids.has(encoded) ||
      typeof row.version !== "number" ||
      !Number.isSafeInteger(row.version) ||
      row.version < 1
    )
      throw new Error("The Collection returned an invalid record.");
    ids.add(encoded);
    const values = object(row.values!);
    return {
      id,
      version: row.version,
      values: Object.fromEntries(
        Object.entries(values).filter(([fieldId]) => allowedFields.includes(fieldId)),
      ),
    };
  });
  let nextCursor: TransactionalCursor | null = null;
  if (result.nextCursor !== null) {
    const cursor = object(result.nextCursor!);
    if (!Object.hasOwn(cursor, "value"))
      throw new Error("The Collection returned an invalid cursor.");
    nextCursor = { id: key(cursor.id), value: cursor.value! };
  }
  return { rows, nextCursor };
}
/** A value from the table as the Collection's operations take it, or undefined for a kind they can't take. */
export function jsonValue(value: CollectionValue): AppBackendJson | undefined {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (!Array.isArray(value)) return undefined;
  const items: AppBackendJson[] = [];
  for (const entry of value) {
    const item = jsonValue(entry);
    if (item === undefined) return undefined;
    items.push(item);
  }
  return items;
}
export function display(value: AppBackendJson | undefined): string {
  if (value === undefined || value === null) return "";
  if (Array.isArray(value)) return value.map(display).join(", ");
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}
export function supportsInput(field: TransactionalField): boolean {
  return field.type !== "relation" && field.type !== "attachment" && field.type !== "vector";
}
/** A sole choice field gives a board its columns. With no choices, use the only possible grouping. */
export function boardGroup(fields: readonly TransactionalField[]): string | undefined {
  const choices = fields.filter((field) => field.type === "select");
  return choices.length === 1
    ? choices[0]!.fieldId
    : fields.length === 1
      ? fields[0]!.fieldId
      : undefined;
}
/** What a field's stored values mean: two definitions with one shape read the same values the same way. A rename or `required` keeps it. */
export function fieldShape(field: TransactionalField): string {
  return JSON.stringify([
    field.type,
    field.options ?? null,
    field.relation ?? null,
    field.dimensions ?? null,
  ]);
}
/**
 * Whether a value typed under one definition of a field can't be saved under
 * its definition now, or at all once the field is gone. An empty value fits
 * any field, and a choice fits while it is still one of the options.
 */
export function cannotTake(
  typedUnder: TransactionalField,
  now: TransactionalField | undefined,
  value: AppBackendJson,
): boolean {
  if (isEmptyValue(value)) return false;
  if (
    !now ||
    now.type !== typedUnder.type ||
    JSON.stringify(now.relation ?? null) !== JSON.stringify(typedUnder.relation ?? null)
  )
    return true;
  if (now.type !== "select" && now.type !== "multi-select") return false;
  return (Array.isArray(value) ? value : [value]).some(
    (option) => typeof option !== "string" || !now.options?.includes(option),
  );
}
export function initialValue(field: TransactionalField): AppBackendJson {
  return field.default ?? emptyValue(field);
}
/** The value a field holds when nothing is chosen or typed. */
export function emptyValue(field: TransactionalField): AppBackendJson {
  return field.type === "checkbox"
    ? false
    : field.type === "multi-select" || field.relation?.many
      ? []
      : null;
}
export function isEmptyValue(value: AppBackendJson): boolean {
  return value === null || value === "" || (Array.isArray(value) && value.length === 0);
}
/** Whether a cell already holds a value. Nothing typed is the same nothing, however the field stores it. */
export const sameValue = (a: AppBackendJson, b: AppBackendJson) =>
  JSON.stringify(a) === JSON.stringify(b) || (isEmptyValue(a) && isEmptyValue(b));
// Only numeric primary keys need to be integers. A relation can also
// point to a required unique text or number field.
export function validRelationValue(
  field: TransactionalField,
  value: unknown,
  dataset?: TransactionalDatasetDescription,
): value is AppBackendJson {
  const relation = field.relation;
  const table = relation && dataset?.tables.find((table) => table.tableId === relation.tableId);
  const target = table?.fields.find((candidate) => candidate.fieldId === relation?.fieldId);
  const primary = !!relation && table?.primaryKeyFieldId === relation.fieldId;
  const validKey = (key: unknown) => {
    if (primary && !isRecordKey(key)) return false;
    if (typeof key === "string") return key !== "" && target?.type !== "number";
    return target?.type !== "text" && typeof key === "number" && Number.isFinite(key);
  };
  return field.relation?.many
    ? Array.isArray(value) &&
        value.length <= 100 &&
        value.every(validKey) &&
        new Set(value).size === value.length
    : validKey(value);
}
export function inputProblem(
  field: TransactionalField,
  value: AppBackendJson,
  dataset?: TransactionalDatasetDescription,
): string | null {
  if (value === null || value === "") return field.required ? `Enter ${field.name}.` : null;
  if (field.type === "number" && (typeof value !== "number" || !Number.isFinite(value)))
    return "Enter a number.";
  if (field.type === "date" && (typeof value !== "string" || !isDatasetDate(value)))
    return "Enter a date.";
  if (
    field.type === "attachment" &&
    (typeof value !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(value))
  )
    return `Choose a file for ${field.name}.`;
  if (field.type === "relation" && !validRelationValue(field, value, dataset))
    return `Choose a related record for ${field.name}.`;
  if (field.type === "url" && (typeof value !== "string" || !isDatasetWebAddress(value)))
    return "Enter a web address.";
  return null;
}
