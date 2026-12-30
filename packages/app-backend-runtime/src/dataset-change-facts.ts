import { parseAppBackendJson, type AppBackendJson } from "@dohc/security-contract/app-backend";
import {
  datasetColumnFields,
  type DatasetColumnField,
  type DatasetDefinition,
  type DatasetTable,
} from "@dohc/security-contract/dataset";
import { losslessDatasetNumber } from "@dohc/security-contract/dataset-conversion";

// What one dataset commit changed, record by record, for automation triggers.
//
// A commit's changeset is the SQLite session changeset the host journals with
// the event (ADR 0011). This module reads it without a database: decode the
// changeset into row changes, then map each row's columns to the approved
// definition's fields. It trusts nothing it reads and throws
// DatasetChangeFactsError on anything it cannot read exactly.
//
// The changeset format is SQLite's (sqlite3session.h, "Changeset Format").
// Each table block is the byte 0x54, a varint column count, one byte per column
// that is nonzero for a primary key column, and the NUL-terminated table name.
// Then come its changes: the operation (INSERT 18, UPDATE 23, DELETE 9), an
// "indirect" byte, and the old record (DELETE and UPDATE) and new record
// (INSERT and UPDATE). A record holds one value per column: a type byte, then
// 8 big-endian bytes for an integer or a real, a varint length and bytes for
// text or a blob, and nothing for NULL or "undefined". In an UPDATE, a column
// the change did not touch is undefined, except the old record's primary key
// columns. A session collapses several changes to one row into one, and
// records a change of primary key as a DELETE and an INSERT.

export class DatasetChangeFactsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatasetChangeFactsError";
  }
}

/** A stored SQLite value. Integers are bigints, so none loses precision. */
export type ChangesetValue = null | bigint | number | string | Uint8Array;

export interface ChangesetRow<Value = ChangesetValue> {
  table: string;
  operation: "insert" | "update" | "delete";
  /** Whether the change came from a trigger or foreign key action. */
  indirect: boolean;
  /** Primary key flags, one per column. */
  primaryKey: readonly boolean[];
  /** One entry per column, undefined where the change holds no value. Empty for an INSERT. */
  old: ReadonlyArray<Value | undefined>;
  /** One entry per column, undefined where the change holds no value. Empty for a DELETE. */
  new: ReadonlyArray<Value | undefined>;
}

/**
 * A row change as recorded, with each value's own bytes, and where its bytes are. An UPDATE here can give its row a new
 * primary key, which SQLite can't apply.
 */
export interface ChangesetRecord<Value = Uint8Array> extends ChangesetRow<Value> {
  /** Where the header that names its table starts. That table's first record starts where the header ends. */
  header: number;
  start: number;
  end: number;
}

export interface DatasetFieldChange {
  fieldId: string;
  /** Null for a record that was added. */
  previous: AppBackendJson;
  /** Null for a record that was removed. */
  next: AppBackendJson;
}

export interface DatasetChangeFact {
  kind: "added" | "changed" | "removed";
  datasetId: string;
  tableId: string;
  recordId: string | number;
  /** The record's version after the change, or before a removal. Null when the change does not state one. */
  version: number | null;
  /** Every field of an added or removed record; only the changed fields of a changed record. */
  fields: DatasetFieldChange[];
}

const TABLE_HEADER = 0x54;
const PATCHSET_HEADER = 0x50;
const OPERATIONS = new Map<number, ChangesetRow["operation"]>([
  [18, "insert"],
  [23, "update"],
  [9, "delete"],
]);
// SQLite's own ceiling on columns in a table (SQLITE_MAX_COLUMN).
const MAX_COLUMNS = 32_767;
const VERSION_COLUMN = "_record_version";
// Exact text: invalid UTF-8 is an error, and a leading U+FEFF stays part of it.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function fail(message: string): never {
  throw new DatasetChangeFactsError(message);
}

class Reader {
  offset = 0;
  constructor(readonly bytes: Uint8Array) {}

  get done(): boolean {
    return this.offset >= this.bytes.byteLength;
  }

  byte(): number {
    if (this.done) fail("The saved change ends early.");
    return this.bytes[this.offset++]!;
  }

  take(length: number): Uint8Array {
    if (length > this.bytes.byteLength - this.offset) fail("The saved change ends early.");
    const slice = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  // SQLite's varint: big-endian groups of 7 bits, high bit set on every byte
  // but the last; a ninth byte carries 8 bits. Lengths and counts here fit in
  // a safe integer, and a larger one cannot be real.
  varint(): number {
    let value = 0n;
    for (let index = 0; index < 9; index += 1) {
      const byte = this.byte();
      if (index === 8) return safe((value << 8n) | BigInt(byte));
      value = (value << 7n) | BigInt(byte & 0x7f);
      if ((byte & 0x80) === 0) return safe(value);
    }
    return fail("The saved change holds an unreadable number.");
  }
}

function text(bytes: Uint8Array, what: string): string {
  try {
    return utf8.decode(bytes);
  } catch {
    return fail(`The saved change holds ${what} that is not UTF-8.`);
  }
}

function safe(value: bigint): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER))
    fail("The saved change holds a length it cannot have.");
  return Number(value);
}

function readValue(reader: Reader): ChangesetValue | undefined {
  const type = reader.byte();
  switch (type) {
    case 0:
      return undefined;
    case 1:
    case 2: {
      const bytes = reader.take(8);
      const view = new DataView(bytes.buffer, bytes.byteOffset, 8);
      return type === 1 ? view.getBigInt64(0) : view.getFloat64(0);
    }
    case 3:
      return text(reader.take(reader.varint()), "text");
    case 4:
      return reader.take(reader.varint()).slice();
    case 5:
      return null;
    default:
      return fail("The saved change holds a value of an unknown type.");
  }
}

/** A value's type and bytes as the change holds them, so text that is not UTF-8 stays as it is. */
function readBytes(reader: Reader): Uint8Array | undefined {
  const start = reader.offset;
  const type = reader.byte();
  if (type === 0) return undefined;
  if (type === 1 || type === 2) reader.take(8);
  else if (type === 3 || type === 4) reader.take(reader.varint());
  else if (type !== 5) fail("The saved change holds a value of an unknown type.");
  return reader.bytes.subarray(start, reader.offset);
}

/** What a value's bytes hold, with text as its bytes. */
export function changesetValue(bytes: Uint8Array): null | bigint | number | Uint8Array {
  const reader = new Reader(bytes);
  if (bytes[0] !== 3) return readValue(reader) as null | bigint | number | Uint8Array;
  reader.byte();
  return reader.take(reader.varint());
}

function readRecord<Value>(
  reader: Reader,
  columns: number,
  defined: boolean,
  read: (reader: Reader) => Value | undefined,
): Array<Value | undefined> {
  const values: Array<Value | undefined> = [];
  for (let column = 0; column < columns; column += 1) {
    const value = read(reader);
    if (defined && value === undefined) fail("An added or removed record lacks a value.");
    values.push(value);
  }
  return values;
}

/** Every change in a changeset, in order. Stops at the first thing it cannot read. */
export function* decodeChangeset(bytes: Uint8Array): Generator<ChangesetRow> {
  for (const { header: _header, start: _start, end: _end, ...row } of readChangeset(
    bytes,
    readValue,
  )) {
    if (row.operation === "update") checkUpdate(row.primaryKey, row.old, row.new);
    yield row;
  }
}

/** Every change in a changeset, in order, as recorded. */
export const changesetRecords = (bytes: Uint8Array) => readChangeset(bytes, readBytes);

/** The values in an INSERT or DELETE record. */
export const changesetRecordValues = (record: Uint8Array, columns: number) =>
  readRecord(new Reader(record.subarray(2)), columns, true, readBytes) as Uint8Array[];

function* readChangeset<Value>(
  bytes: Uint8Array,
  read: (reader: Reader) => Value | undefined,
): Generator<ChangesetRecord<Value>> {
  const reader = new Reader(bytes);
  while (!reader.done) {
    const block = reader.offset;
    const header = reader.byte();
    if (header === PATCHSET_HEADER) fail("The saved change has the wrong format.");
    if (header !== TABLE_HEADER) fail("The saved change does not name its table.");
    const columns = reader.varint();
    if (columns < 1 || columns > MAX_COLUMNS)
      fail("The saved change names a table with an impossible field count.");
    const primaryKey = [...reader.take(columns)].map((flag) => flag !== 0);
    if (!primaryKey.includes(true)) fail("The saved change names a table without a primary key.");
    const end = reader.bytes.indexOf(0, reader.offset);
    if (end < 0) fail("The saved change ends early.");
    const table = text(reader.take(end - reader.offset), "a table name");
    reader.byte();
    if (table.length === 0) fail("The saved change names a table without a name.");
    // A session never writes a table without a change to it.
    const nextHeader = () =>
      reader.bytes[reader.offset] === TABLE_HEADER ||
      reader.bytes[reader.offset] === PATCHSET_HEADER;
    if (reader.done || nextHeader()) fail("The saved change names a table without changes.");
    while (!reader.done && !nextHeader()) {
      const start = reader.offset;
      const operation = OPERATIONS.get(reader.byte());
      if (operation === undefined) fail("The saved change holds an unknown kind of edit.");
      const indirect = reader.byte();
      if (indirect > 1) fail("The saved change holds an unreadable edit.");
      const old =
        operation === "insert" ? [] : readRecord(reader, columns, operation === "delete", read);
      const next =
        operation === "delete" ? [] : readRecord(reader, columns, operation === "insert", read);
      yield {
        table,
        operation,
        indirect: indirect === 1,
        primaryKey,
        old,
        new: next,
        header: block,
        start,
        end: reader.offset,
      };
    }
  }
}

// An UPDATE keeps each primary key column in its old record only, and holds
// both values of every column it changed.
function checkUpdate(
  primaryKey: readonly boolean[],
  old: ReadonlyArray<ChangesetValue | undefined>,
  next: ReadonlyArray<ChangesetValue | undefined>,
): void {
  primaryKey.forEach((key, column) => {
    const readable = key
      ? old[column] !== undefined && next[column] === undefined
      : (old[column] === undefined) === (next[column] === undefined);
    if (!readable) fail("The saved change holds an unreadable update.");
  });
}

interface TableMap {
  table: DatasetTable;
  primaryKey: number;
  version: number | null;
  fields: Array<{ field: DatasetColumnField; column: number }>;
}

function columnIndex(columns: readonly string[], name: string): number {
  const lower = name.toLowerCase();
  return columns.findIndex((column) => column.toLowerCase() === lower);
}

/** Map the approved fields to the physical column order shared by all changes to a table. */
export function changesetColumns(approved: DatasetTable, columns: readonly string[]): TableMap {
  if (
    columns.some((column) => typeof column !== "string" || column.length === 0) ||
    new Set(columns.map((column) => column.toLowerCase())).size !== columns.length
  ) {
    fail(`The fields reported for ${approved.sqlName} do not match its changes.`);
  }
  const primaryKey = columnIndex(columns, approved.primaryKey);
  const fields = datasetColumnFields(approved).map((field) => ({
    field,
    column: columnIndex(columns, field.sqlColumn),
  }));
  if (primaryKey < 0 || fields.some(({ column }) => column < 0))
    fail(`The fields reported for ${approved.sqlName} lack an approved field.`);
  const version = columnIndex(columns, VERSION_COLUMN);
  return { table: approved, primaryKey, version: version < 0 ? null : version, fields };
}

function tableMap(
  definition: DatasetDefinition,
  row: ChangesetRow,
  columns: readonly string[] | undefined,
): TableMap {
  const { table } = row;
  const approved = definition.tables.find(
    (candidate) => candidate.sqlName.toLowerCase() === table.toLowerCase(),
  );
  if (!approved)
    fail(`The saved change edits ${table}, which the Collection's approved rules do not have.`);
  if (!Array.isArray(columns) || columns.length !== row.primaryKey.length)
    fail(`The fields reported for ${table} do not match its changes.`);
  const map = changesetColumns(approved, columns);
  checkKey(map, row);
  return map;
}

function checkKey(map: TableMap, row: ChangesetRow): void {
  if (!row.primaryKey.every((key, column) => key === (column === map.primaryKey))) {
    fail(
      `The saved change finds records in ${row.table} by something other than its approved primary key, ${map.table.primaryKey}.`,
    );
  }
}

// Array text from a multi-select or a to-many relation. Text that is not a
// JSON array stays text. A number in it must read back exactly, as a number
// field's text must when a migration converts it.
function jsonArray(value: string, name: string, exact = true): AppBackendJson[] | null {
  let inexact = false;
  type Reviver = (key: string, parsed: unknown, context?: { source?: string }) => unknown;
  const reviver: Reviver = (_key, parsed, context) => {
    if (
      typeof parsed === "number" &&
      (context?.source === undefined || losslessDatasetNumber(context.source) === null)
    )
      inexact = true;
    return parsed;
  };
  let parsed: unknown;
  try {
    // Node's JSON.parse passes each primitive's source text to the reviver.
    parsed = (JSON.parse as (text: string, reviver: Reviver) => unknown)(value, reviver);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  if (inexact && exact) fail(`${name} holds a number too large to read exactly.`);
  try {
    return parseAppBackendJson(parsed) as AppBackendJson[];
  } catch {
    return fail(`${name} holds a list dohc cannot read.`);
  }
}

// A stored value as the field's type reads it, the way generated operations
// decode rows: a checkbox is 0 or 1, and a multi-select or a to-many relation
// is a JSON array in text.
export function fieldValue(field: DatasetColumnField, value: ChangesetValue): AppBackendJson {
  if (value === null) return null;
  if (value instanceof Uint8Array) fail(`${field.name} holds bytes, which no field type can hold.`);
  const number = typeof value === "bigint" ? integer(value, field.name) : value;
  if (typeof number === "number" && !Number.isFinite(number))
    fail(`${field.name} holds a number dohc cannot read.`);
  if (field.type === "checkbox" && (number === 0 || number === 1)) return number === 1;
  if ((field.type === "multi-select" || field.relation?.many) && typeof number === "string") {
    return jsonArray(number, field.name) ?? number;
  }
  // A vector's numbers are measurements, so one written with more digits than it holds still reads.
  if (field.type === "vector" && typeof number === "string")
    return jsonArray(number, field.name, false) ?? number;
  return number;
}

function integer(value: bigint, name: string): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
    fail(`${name} holds a whole number too large to read exactly.`);
  }
  return Number(value);
}

function recordId(map: TableMap, value: ChangesetValue | undefined): string | number {
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "bigint") return integer(value, map.table.name);
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  return fail(`A changed record in ${map.table.name} has no readable id.`);
}

function version(map: TableMap, value: ChangesetValue | undefined): number | null {
  if (map.version === null || value === undefined) return null;
  const number = typeof value === "bigint" ? integer(value, VERSION_COLUMN) : value;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) {
    fail(`A changed record in ${map.table.name} has an unreadable version.`);
  }
  return number;
}

/**
 * What a committed changeset did to each record, as change facts. `columns`
 * names each approved table's columns in database order, from the worker's
 * prepare result. A changed record whose change touched no approved field,
 * such as one that only raised its version, yields nothing.
 */
export function* datasetChangeFacts(input: {
  definition: DatasetDefinition;
  changeset: Uint8Array;
  columns: Readonly<Record<string, readonly string[]>>;
}): Generator<DatasetChangeFact> {
  const maps = new Map<string, TableMap>();
  for (const row of decodeChangeset(input.changeset)) {
    let map = maps.get(row.table);
    if (!map) {
      map = tableMap(
        input.definition,
        row,
        Object.hasOwn(input.columns, row.table) ? input.columns[row.table] : undefined,
      );
      maps.set(row.table, map);
    } else {
      checkKey(map, row);
    }
    const base = { datasetId: input.definition.datasetId, tableId: map.table.tableId };
    if (row.operation === "insert" || row.operation === "delete") {
      const values = row.operation === "insert" ? row.new : row.old;
      yield {
        kind: row.operation === "insert" ? "added" : "removed",
        ...base,
        recordId: recordId(map, values[map.primaryKey]),
        version: version(map, values[map.version ?? -1]),
        fields: map.fields.map(({ field, column }) => {
          const value = fieldValue(field, values[column]!);
          return {
            fieldId: field.fieldId,
            previous: row.operation === "insert" ? null : value,
            next: row.operation === "insert" ? value : null,
          };
        }),
      };
      continue;
    }
    const fields = map.fields.flatMap(({ field, column }) => {
      const next = row.new[column];
      return next === undefined
        ? []
        : [
            {
              fieldId: field.fieldId,
              previous: fieldValue(field, row.old[column]!),
              next: fieldValue(field, next),
            },
          ];
    });
    if (fields.length === 0) continue;
    yield {
      kind: "changed",
      ...base,
      recordId: recordId(map, row.old[map.primaryKey]),
      version: version(map, map.version === null ? undefined : row.new[map.version]),
      fields,
    };
  }
}
