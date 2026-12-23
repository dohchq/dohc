import { DatabaseSync, type StatementSync } from "node:sqlite";
import {
  DatasetChangeFactsError,
  changesetRecordValues,
  changesetRecords,
  changesetValue,
  type ChangesetRecord,
} from "./dataset-change-facts.js";

// Corrects how a SQLite session records rows whose primary keys are equal but not identical.
//
// Keys such as 'a' and 'A' under NOCASE, or 1 and 1.0, compare equal. A session tells rows apart by the exact key, but
// finds each row again by comparing. So one row can get two records that SQLite can't apply together. A REAL key needs
// no change of key for this: a session reads the 1.0 it stored back as 1, so adding a row and then editing it is enough.
// This keeps one record of what happened to each row. A key that changed is recorded as any other change of key is: the
// old row removed, then the new one added.

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const DELETE = 9;
// SQLite's own limits: a changeset numbers key columns in one byte, and a query returns up to 2,000 values.
const MAX_KEY_COLUMNS = 255;
const MAX_COLUMNS = 1000;

/** How a table's columns compare, which no pragma tells. An index on a column compares as it does. */
function columnCollations(sql: string, name: string, columns: readonly string[]): string[] {
  const scratch = new DatabaseSync(":memory:");
  try {
    scratch.exec(sql);
    scratch.exec(`CREATE INDEX dohc_columns ON ${quote(name)}(${columns.map(quote).join(",")})`);
    return scratch
      .prepare("PRAGMA index_xinfo(dohc_columns)")
      .all()
      .filter((key) => key.key === 1)
      .map((key) => String(key.coll));
  } finally {
    scratch.close();
  }
}

interface Lookup {
  /** Reads a row's stored key, by an equal one. */
  key: string;
  /** Reads a row's stored values. */
  row: string;
}

/** How to find a table's rows by primary key, or undefined for a table to leave alone. */
function lookup(db: DatabaseSync, name: string, columns: readonly string[]): Lookup | undefined {
  const index = db
    .prepare(`PRAGMA index_list(${quote(name)})`)
    .all()
    .find((entry) => entry.origin === "pk");
  // An INTEGER PRIMARY KEY has no index, and each whole number is stored one way.
  if (!index || columns.length > MAX_COLUMNS) return undefined;
  const key = db
    .prepare(`PRAGMA index_xinfo(${quote(String(index.name))})`)
    .all()
    .filter((column) => column.key === 1);
  if (key.length > MAX_KEY_COLUMNS) return undefined;
  const names = key.map((column) => String(column.name));
  const types = new Map(
    db
      .prepare(`PRAGMA table_info(${quote(name)})`)
      .all()
      .map((column) => [column.name, String(column.type)]),
  );
  // Only a STRICT table keeps a whole number column to integers: others can hold -9223372036854775808.0.
  const single = db.prepare(`PRAGMA table_list(${quote(name)})`).get()!.strict
    ? /INT|TEXT/i
    : /^(?!.*INT).*(CHAR|CLOB|TEXT)/i;
  if (
    key.every((column) => column.coll === "BINARY" && single.test(types.get(String(column.name))!))
  )
    return undefined;
  // When a key compares in another way than its column does, a session can record the wrong row, so its records can't
  // show what to correct.
  const { sql } = db
    .prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?")
    .get(name)!;
  const collations = columnCollations(String(sql), name, names);
  if (key.some((column, position) => column.coll !== collations[position])) return undefined;
  const keyColumns = columns.filter((column) => names.includes(column)).map(quote);
  // Text is bound and read as bytes, because it might not be UTF-8.
  const where = keyColumns.map(
    (column) => `${column}=CASE ? WHEN 3 THEN CAST(? AS TEXT) ELSE ? END`,
  );
  const select = (read: string[]) =>
    `SELECT ${read.map(
      (column) =>
        `typeof(${column}),CASE typeof(${column}) WHEN 'text' THEN CAST(${column} AS BLOB) ELSE ${column} END`,
    )} FROM ${quote(name)} WHERE ${where.join(" AND ")}`;
  return { key: select(keyColumns), row: select(columns.map(quote)) };
}

function varint(value: number): number[] {
  const bytes = [value & 0x7f];
  for (let rest = Math.floor(value / 128); rest > 0; rest = Math.floor(rest / 128))
    bytes.unshift((rest & 0x7f) | 0x80);
  return bytes;
}

/** A value's bytes in SQLite's changeset format. */
function encoded(type: string, value: null | bigint | number | Uint8Array): Uint8Array {
  if (value === null) return Buffer.from([5]);
  if (value instanceof Uint8Array)
    return Buffer.concat([Buffer.from([type === "text" ? 3 : 4, ...varint(value.length)]), value]);
  const bytes = Buffer.alloc(9);
  bytes[0] = typeof value === "bigint" ? 1 : 2;
  if (typeof value === "bigint") bytes.writeBigInt64BE(value, 1);
  else bytes.writeDoubleBE(value, 1);
  return bytes;
}

const ZERO = encoded("real", 0);
const NEGATIVE_ZERO = encoded("real", -0);

/**
 * A stored key, as a value that only an identical key equals. A session records no change between -0.0 and 0, so a copy
 * can hold the other one, and they count as identical here. A Set holds them as one too.
 */
function exact(key: readonly Uint8Array[]): string | number {
  if (key.length === 1 && key[0]![0] === 2) return changesetValue(key[0]!) as number;
  return Buffer.concat(
    key.map((value) => (Buffer.compare(value, NEGATIVE_ZERO) ? value : ZERO)),
  ).toString("latin1");
}

/** Whether two values are the same. A number key can be recorded as -0.0 in one record and 0 in another. */
const same = (one: Uint8Array, other: Uint8Array) =>
  one[0] === 2 && other[0] === 2
    ? changesetValue(one) === changesetValue(other)
    : Buffer.compare(one, other) === 0;

/** What the first reading learns about one table's records, by stored key. */
interface TableChanges {
  /** Rows that need no INSERT, because they were there before or have one already. */
  added: Set<string | number>;
  /** Rows there before that now have an equal key, and the record that removes each once the change states the row. */
  replaced: Map<string | number, { removal: Uint8Array; stated: boolean }>;
}

type Read = (
  table: string,
  what: keyof Lookup,
  key: readonly Uint8Array[],
) => Uint8Array[] | undefined;

/** `columns` lists each table's columns in the order a changeset records them. The schema must stay fixed. */
export function createKeyChangeCorrection(
  db: DatabaseSync,
  tables: readonly string[],
  columns: Readonly<Record<string, readonly string[]>>,
) {
  const lookups = new Map<string, Lookup>();
  for (const table of tables) {
    const found = lookup(db, table, columns[table]!);
    if (found) lookups.set(table, found);
  }

  /** The primary key in a record, or undefined to leave the record alone. */
  function keyOf(record: ChangesetRecord): Uint8Array[] | undefined {
    const { table, primaryKey } = record;
    if (!lookups.has(table) || columns[table]!.length !== primaryKey.length) return undefined;
    const key = (record.operation === "insert" ? record.new : record.old).filter(
      (_, column) => primaryKey[column],
    );
    return key.includes(undefined) ? undefined : (key as Uint8Array[]);
  }

  // Reads the change again for each step instead of holding its records, because it can have very many.
  function corrected(changeset: Uint8Array, read: Read): Uint8Array {
    // By where each table's header starts.
    const changes = new Map<number, TableChanges>();
    let replacing = false;
    for (const record of changesetRecords(changeset)) {
      const key = keyOf(record);
      if (!key) continue;
      let change = changes.get(record.header);
      if (!change) {
        change = { added: new Set(), replaced: new Map() };
        changes.set(record.header, change);
      }
      const before = record.operation === "insert" && read(record.table, "key", key);
      if (!before) continue;
      const stored = exact(before);
      // The same stored key means the row was put back, and an UPDATE states any other change to it.
      if (stored === exact(key)) change.added.add(stored);
      else if (!change.replaced.has(stored)) {
        // The row as this change says it was, so that SQLite finds a conflict if it was different.
        let position = 0;
        const row = record.new.map((value, column) =>
          record.primaryKey[column] ? before[position++]! : value!,
        );
        const removal = Buffer.concat([Buffer.from([DELETE, record.indirect ? 1 : 0]), ...row]);
        change.replaced.set(stored, { removal, stated: false });
        replacing = true;
      }
    }
    if (!changes.size) return changeset;
    if (replacing)
      for (const record of changesetRecords(changeset)) {
        const replaced = changes.get(record.header)?.replaced;
        if (!replaced?.size || record.operation === "insert") continue;
        const key = keyOf(record);
        const stored = key && exact(key);
        const row = stored !== undefined && replaced.get(stored);
        if (!row) continue;
        const { removal } = row;
        // A change that already removes the row needs no other record for it.
        if (record.operation === "delete") replaced.delete(stored);
        else {
          row.stated = true;
          row.removal = Buffer.concat([
            removal.subarray(0, 2),
            ...changesetRecordValues(removal, record.old.length).map(
              (value, column) => record.old[column] ?? value,
            ),
          ]);
        }
      }
    // A changed key is always stated. Without that, these records have another row, and SQLite finds the conflict.
    for (const { replaced } of changes.values())
      for (const { stated } of replaced.values()) if (!stated) return changeset;

    function drops(record: ChangesetRecord): boolean {
      const change = changes.get(record.header);
      const key = change && keyOf(record);
      if (!key) return false;
      const stored = exact(key);
      if (record.operation === "insert") {
        if (change.added.has(stored)) return true;
        change.added.add(stored);
        return false;
      }
      if (change.replaced.has(stored)) return true;
      // Without the row to change, this was recorded for one that the same action added.
      const before = read(record.table, "key", key);
      return !before || exact(before) !== stored;
    }
    const parts: Uint8Array[] = [];
    let from = 0;
    let to = 0;
    const flush = () => {
      if (to > from) parts.push(changeset.subarray(from, to));
      from = to;
    };
    const keep = (start: number, end: number) => {
      if (start !== to) {
        flush();
        from = start;
      }
      to = end;
    };
    let changed = false;
    let header = -1;
    let headerEnd = 0;
    let named = false;
    for (const record of changesetRecords(changeset)) {
      if (record.header !== header) {
        header = record.header;
        headerEnd = record.start;
        named = false;
      }
      if (drops(record)) {
        changed = true;
        continue;
      }
      if (!named) {
        named = true;
        keep(header, headerEnd);
        const removals = changes.get(header)?.replaced;
        if (removals?.size) {
          changed = true;
          flush();
          for (const { removal } of removals.values()) parts.push(removal);
        }
      }
      keep(record.start, record.end);
    }
    if (!changed) return changeset;
    flush();
    return new Uint8Array(Buffer.concat(parts));
  }

  /** Whether a change's records, as SQLite recorded them, tell what each of their rows holds now. */
  function agrees(changeset: Uint8Array, read: Read): boolean {
    for (const record of changesetRecords(changeset)) {
      const key = keyOf(record);
      if (!key) continue;
      const row = read(record.table, "row", key);
      const states = (value: Uint8Array | undefined, column: number) => {
        const stated = value ?? (record.primaryKey[column] ? record.old[column] : undefined);
        return !stated || same(stated, row![column]!);
      };
      if (record.operation === "delete" ? row : !row || !record.new.every(states)) return false;
    }
    return true;
  }

  function reading<Result>(records: () => DatabaseSync, run: (read: Read) => Result): Result {
    let db: DatabaseSync | undefined;
    let began = false;
    const statements = new Map<string, StatementSync>();
    try {
      return run((table, what, key) => {
        let select = statements.get(`${what} ${table}`);
        if (!select) {
          db ??= records();
          // One read transaction, because starting one for each lookup is slow.
          if (!db.isTransaction) {
            db.exec("BEGIN");
            began = true;
          }
          select = db.prepare(lookups.get(table)![what]);
          select.setReadBigInts(true);
          select.setReturnArrays(true);
          statements.set(`${what} ${table}`, select);
        }
        const found = select.get(
          ...key.flatMap((bytes) => {
            const value = changesetValue(bytes);
            return [bytes[0]!, value, value];
          }),
        ) as unknown as Array<null | bigint | number | string | Uint8Array> | undefined;
        if (!found) return undefined;
        const values: Uint8Array[] = [];
        for (let index = 0; index < found.length; index += 2)
          values.push(encoded(found[index] as string, found[index + 1] as Uint8Array));
        return values;
      });
    } finally {
      if (began) db!.exec("COMMIT");
    }
  }

  return {
    /** Whether any table has keys to correct. */
    needed: lookups.size > 0,
    /** The change as SQLite can apply it to `before`, the records it was made to. Usually the same bytes. */
    correct(changeset: Uint8Array, before: () => DatabaseSync): Uint8Array {
      if (!changeset.byteLength) return changeset;
      try {
        return reading(before, (read) => corrected(changeset, read));
      } catch (error) {
        if (!(error instanceof DatasetChangeFactsError)) throw error;
        return changeset;
      }
    },
    /**
     * Whether applying a corrected change to `after` gave the rows that the change recorded. SQLite finds no conflict in
     * the records that a correction leaves out.
     */
    holds: (recorded: Uint8Array, after: DatabaseSync) =>
      reading(
        () => after,
        (read) => agrees(recorded, read),
      ),
  };
}
