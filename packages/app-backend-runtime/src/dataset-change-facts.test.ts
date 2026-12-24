import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { DatasetDefinition, DatasetField } from "@dohc/security-contract/dataset";
import {
  datasetChangeFacts,
  decodeChangeset,
  type ChangesetRow,
  type ChangesetValue,
} from "./dataset-change-facts.ts";

// A small, seeded generator, so a failing case names its seed and repeats.
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

type Stored = ChangesetValue;

function sameValue(left: Stored | undefined, right: Stored | undefined): boolean {
  if (left instanceof Uint8Array || right instanceof Uint8Array) {
    return (
      left instanceof Uint8Array &&
      right instanceof Uint8Array &&
      Buffer.from(left).equals(Buffer.from(right))
    );
  }
  return typeof left === typeof right && Object.is(left, right);
}

function key(values: readonly (Stored | undefined)[]): string {
  return JSON.stringify(
    values.map((value) =>
      value instanceof Uint8Array
        ? `blob:${Buffer.from(value).toString("hex")}`
        : typeof value === "bigint"
          ? `int:${value}`
          : value,
    ),
  );
}

interface FuzzTable {
  name: string;
  columns: string[];
  primaryKey: boolean[];
  /** Only a trigger writes this table, so a session marks its changes indirect. */
  indirect?: boolean;
}

// Every row of a table, keyed by primary key, with SQLite's own storage types.
function snapshot(db: DatabaseSync, table: FuzzTable): Map<string, Stored[]> {
  const statement = db.prepare(
    `SELECT ${table.columns.map((column) => `"${column}"`).join(",")} FROM "${table.name}"`,
  );
  statement.setReadBigInts(true);
  const rows = new Map<string, Stored[]>();
  for (const row of statement.all()) {
    const values = table.columns.map((column) => row[column] as Stored);
    rows.set(key(values.filter((_, index) => table.primaryKey[index])), values);
  }
  return rows;
}

// The net change a session records: rows added, rows removed, and for rows
// kept, the primary key and the old and new values of each changed column.
function expectedRows(
  table: FuzzTable,
  before: Map<string, Stored[]>,
  after: Map<string, Stored[]>,
): Map<string, ChangesetRow> {
  const rows = new Map<string, ChangesetRow>();
  const base = {
    table: table.name,
    indirect: table.indirect === true,
    primaryKey: table.primaryKey,
  };
  for (const [id, values] of after) {
    const old = before.get(id);
    if (!old) {
      rows.set(`${table.name}:${id}`, { ...base, operation: "insert", old: [], new: values });
      continue;
    }
    const changed = values.map(
      (value, index) => !table.primaryKey[index] && !sameValue(value, old[index]),
    );
    if (!changed.includes(true)) continue;
    rows.set(`${table.name}:${id}`, {
      ...base,
      operation: "update",
      old: old.map((value, index) =>
        table.primaryKey[index] || changed[index] ? value : undefined,
      ),
      new: values.map((value, index) => (changed[index] ? value : undefined)),
    });
  }
  for (const [id, values] of before) {
    if (!after.has(id))
      rows.set(`${table.name}:${id}`, { ...base, operation: "delete", old: values, new: [] });
  }
  return rows;
}

function randomValue(next: () => number, numeric = false): Stored {
  if (numeric)
    return [null, BigInt(Math.floor(next() * 200) - 100), (next() - 0.5) * 1000][
      Math.floor(next() * 3)
    ]!;
  switch (Math.floor(next() * 8)) {
    case 0:
      return null;
    case 1:
      return BigInt(Math.floor(next() * 200) - 100);
    case 2:
      return (next() < 0.5 ? -1n : 1n) * (2n ** 62n + BigInt(Math.floor(next() * 1_000_000)));
    case 3:
      return (next() - 0.5) * 10 ** Math.floor(next() * 300);
    case 4:
      return ["", "a", "Straße", "日本語", "emoji 🙂", "quote \" and ' and \\", "x".repeat(300)][
        Math.floor(next() * 7)
      ]!;
    case 5:
      return Uint8Array.from({ length: Math.floor(next() * 5) }, () => Math.floor(next() * 256));
    case 6:
      return 1.5;
    default:
      return `text ${Math.floor(next() * 50)}`;
  }
}

function bind(value: Stored): Stored {
  return value;
}

type ShapedTable = FuzzTable & { sql: string; integerKey: boolean; numeric?: boolean };

function fuzzTables(next: () => number): ShapedTable[] {
  return Array.from({ length: 1 + Math.floor(next() * 3) }, (_, tableIndex): ShapedTable => {
    const extra = Array.from({ length: 1 + Math.floor(next() * 5) }, (_, index) => `c${index}`);
    const shape = Math.floor(next() * 6);
    const name = `t${tableIndex}`;
    if (shape === 4 || shape === 5) {
      // STRICT keeps each value's type in ANY columns, and stores an integer
      // written to a REAL column as a real.
      const type = shape === 4 ? "ANY" : "REAL";
      return {
        name,
        columns: ["id", ...extra],
        primaryKey: [true, ...extra.map(() => false)],
        integerKey: false,
        numeric: shape === 5,
        sql: `CREATE TABLE "${name}"(id TEXT PRIMARY KEY NOT NULL, ${extra.map((column) => `"${column}" ${type}`).join(", ")}) STRICT`,
      };
    }
    if (shape === 0) {
      return {
        name,
        columns: ["id", ...extra],
        primaryKey: [true, ...extra.map(() => false)],
        integerKey: true,
        sql: `CREATE TABLE "${name}"(id INTEGER PRIMARY KEY, ${extra.map((column) => `"${column}"`).join(", ")})`,
      };
    }
    if (shape === 1) {
      return {
        name,
        columns: ["id", ...extra],
        primaryKey: [true, ...extra.map(() => false)],
        integerKey: false,
        sql: `CREATE TABLE "${name}"(id TEXT PRIMARY KEY NOT NULL, ${extra.map((column) => `"${column}"`).join(", ")})`,
      };
    }
    // A composite key declared in the other order, so key flags are positions.
    const withoutRowid = shape === 3 ? " WITHOUT ROWID" : "";
    return {
      name,
      columns: ["k1", ...extra, "k2"],
      primaryKey: [true, ...extra.map(() => false), true],
      integerKey: false,
      sql: `CREATE TABLE "${name}"(k1 INTEGER NOT NULL, ${extra.map((column) => `"${column}"`).join(", ")}, k2 TEXT NOT NULL, PRIMARY KEY(k2, k1))${withoutRowid}`,
    };
  });
}

function randomKey(table: ShapedTable, next: () => number): Stored[] {
  const id = Math.floor(next() * 12);
  if (table.columns[0] === "id") return [table.integerKey ? BigInt(id) : `r${id}`];
  return [BigInt(id % 4), `k${Math.floor(id / 4)}`];
}

function randomChanges(
  db: DatabaseSync,
  table: ShapedTable,
  next: () => number,
  count: number,
): void {
  const extras = table.columns.filter((_, index) => !table.primaryKey[index]);
  const keyColumns = table.columns.filter((_, index) => table.primaryKey[index]);
  const where = keyColumns.map((column) => `"${column}"=?`).join(" AND ");
  for (let change = 0; change < count; change += 1) {
    const keyValues = randomKey(table, next);
    const choice = next();
    if (choice < 0.4) {
      const values = table.columns.map((column) =>
        table.primaryKey[table.columns.indexOf(column)]
          ? keyValues[keyColumns.indexOf(column)]!
          : randomValue(next, table.numeric),
      );
      db.prepare(
        `INSERT OR IGNORE INTO "${table.name}"(${table.columns.map((column) => `"${column}"`).join(",")}) VALUES(${table.columns.map(() => "?").join(",")})`,
      ).run(...values.map(bind));
    } else if (choice < 0.75) {
      const column = extras[Math.floor(next() * extras.length)]!;
      db.prepare(`UPDATE "${table.name}" SET "${column}"=? WHERE ${where}`).run(
        bind(randomValue(next, table.numeric)),
        ...keyValues,
      );
    } else if (choice < 0.85) {
      // A change of primary key, which a session records as a delete and an insert.
      const moved = randomKey(table, next);
      db.prepare(
        `UPDATE OR IGNORE "${table.name}" SET ${keyColumns.map((column) => `"${column}"=?`).join(",")} WHERE ${where}`,
      ).run(...moved, ...keyValues);
    } else {
      db.prepare(`DELETE FROM "${table.name}" WHERE ${where}`).run(...keyValues);
    }
  }
}

function rowKey(row: ChangesetRow): string {
  const values = row.operation === "insert" ? row.new : row.old;
  return `${row.table}:${key(values.filter((_, index) => row.primaryKey[index]))}`;
}

describe("changeset decoder", () => {
  it.each([1])("reads what a SQLite session recorded, seed %i", (seed) => {
    const next = random(seed);
    const db = new DatabaseSync(":memory:");
    try {
      const tables = fuzzTables(next);
      for (const table of tables) db.exec(table.sql);
      // A trigger's writes are indirect changes.
      const audit: FuzzTable = {
        name: "audit",
        columns: ["n", "note"],
        primaryKey: [true, false],
        indirect: true,
      };
      db.exec(`CREATE TABLE audit(n INTEGER PRIMARY KEY, note TEXT);
        CREATE TRIGGER audit_t0 AFTER INSERT ON t0 BEGIN INSERT INTO audit(note) VALUES('added'); END;`);
      for (const table of tables) randomChanges(db, table, next, 20);
      const before = new Map([...tables, audit].map((table) => [table.name, snapshot(db, table)]));
      const session = db.createSession();
      for (let round = 0; round < 3; round += 1) {
        for (const table of tables) randomChanges(db, table, next, 10);
      }
      const changeset = session.changeset();
      session.close();

      const expected = new Map<string, ChangesetRow>();
      for (const table of [...tables, audit]) {
        for (const [id, row] of expectedRows(table, before.get(table.name)!, snapshot(db, table)))
          expected.set(id, row);
      }
      const decoded = [...decodeChangeset(changeset)];
      const actual = new Map(decoded.map((row) => [rowKey(row), row]));
      expect(actual.size, "a row appeared twice").toBe(decoded.length);
      expect([...actual.keys()].sort()).toEqual([...expected.keys()].sort());
      for (const [id, row] of expected) {
        const found = actual.get(id)!;
        expect(found.operation, id).toBe(row.operation);
        expect(found.indirect, id).toBe(row.indirect);
        expect(found.primaryKey, id).toEqual(row.primaryKey);
        for (const side of ["old", "new"] as const) {
          expect(found[side].length, `${id} ${side}`).toBe(row[side].length);
          found[side].forEach((value, index) =>
            expect(sameValue(value, row[side][index]), `${id} ${side}[${index}]`).toBe(true),
          );
        }
      }
    } finally {
      db.close();
    }
  });
});

const DATASET_ID = "0a1b2c3d-0000-4000-8000-000000000001";
const TABLE_ID = "0a1b2c3d-0000-4000-8000-000000000002";
const field = (
  index: number,
  name: string,
  sqlColumn: string,
  type: DatasetField["type"],
  extra: Partial<DatasetField> = {},
): DatasetField => ({
  fieldId: `0a1b2c3d-0000-4000-8000-00000000010${index}`,
  name,
  sqlColumn,
  type,
  required: false,
  unique: false,
  ...extra,
});
const ID = field(0, "Id", "id", "text", { required: true, unique: true });
const NAME = field(1, "Name", "name", "text");
const DONE = field(2, "Done", "done", "checkbox");
const TAGS = field(3, "Tags", "tags", "multi-select", { options: ["a", "b"] });
const ESTIMATE = field(4, "Estimate", "estimate", "number");
const definition: DatasetDefinition = {
  formatVersion: 1,
  datasetId: DATASET_ID,
  name: "Tasks",
  schemaPath: "Tasks/schema.sql",
  operationsPath: "Tasks/operations.js",
  tables: [
    {
      tableId: TABLE_ID,
      name: "Tasks",
      sqlName: "tasks",
      primaryKey: "id",
      fields: [ID, NAME, DONE, TAGS, ESTIMATE],
    },
  ],
  operations: [],
};
// The columns in another order than the definition's fields, as after a migration.
const TASKS_SQL = `CREATE TABLE tasks(estimate REAL, id TEXT PRIMARY KEY NOT NULL, done INTEGER CHECK (done IN (0,1)), extra TEXT,
  tags TEXT, name TEXT, _record_version INTEGER NOT NULL DEFAULT 1)`;

function commit(
  db: DatabaseSync,
  sql: string,
): { changeset: Uint8Array; columns: Record<string, string[]> } {
  const session = db.createSession();
  db.exec(sql);
  const changeset = session.changeset();
  session.close();
  const columns = {
    tasks: db
      .prepare('PRAGMA table_info("tasks")')
      .all()
      .map((row) => String(row.name)),
  };
  return { changeset, columns };
}

function facts(db: DatabaseSync, sql: string) {
  return [...datasetChangeFacts({ definition, ...commit(db, sql) })];
}

describe("dataset change facts", () => {
  function tasks(): DatabaseSync {
    const db = new DatabaseSync(":memory:");
    db.exec(TASKS_SQL);
    return db;
  }

  it("names every field of an added and a removed record, as the field's type reads it", () => {
    const db = tasks();
    const [added] = facts(
      db,
      `INSERT INTO tasks(id,name,done,tags,estimate,extra) VALUES('t1','Plan',1,'["a","b"]',2.5,'hidden')`,
    );
    const values = {
      [ID.fieldId]: "t1",
      [NAME.fieldId]: "Plan",
      [DONE.fieldId]: true,
      [TAGS.fieldId]: ["a", "b"],
      [ESTIMATE.fieldId]: 2.5,
    };
    expect(added).toEqual({
      kind: "added",
      datasetId: DATASET_ID,
      tableId: TABLE_ID,
      recordId: "t1",
      version: 1,
      fields: definition.tables[0]!.fields.map(({ fieldId }) => ({
        fieldId,
        previous: null,
        next: values[fieldId],
      })),
    });
    const [removed] = facts(db, "DELETE FROM tasks WHERE id='t1'");
    expect(removed).toEqual({
      kind: "removed",
      datasetId: DATASET_ID,
      tableId: TABLE_ID,
      recordId: "t1",
      version: 1,
      fields: definition.tables[0]!.fields.map(({ fieldId }) => ({
        fieldId,
        previous: values[fieldId],
        next: null,
      })),
    });
  });
});
