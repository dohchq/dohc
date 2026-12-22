import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import {
  recoverColumn,
  createMigrationPreviewReport,
  readMigrationPreviewReportPage,
} from "./migration-preview-report.ts";
import type { MigrationPreviewChange } from "./migration-preview-report.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});
function fixture(beforeSql: string, afterSql: string) {
  const directory = mkdtempSync(join(tmpdir(), "dohc-migration-report-"));
  const before = new DatabaseSync(":memory:"),
    after = new DatabaseSync(":memory:");
  cleanups.push(() => {
    before.close();
    after.close();
    rmSync(directory, { recursive: true, force: true });
  });
  before.exec(beforeSql);
  after.exec(afterSql);
  return { before, after, path: join(directory, "report.jsonl"), maxBytes: 1024 * 1024 };
}
it("refuses changed records at removal and reused identities during field recovery", () => {
  const { before, after } = fixture(
    "CREATE TABLE orders(id TEXT PRIMARY KEY, price REAL, _record_version INTEGER, delivery TEXT); INSERT INTO orders VALUES('1', 10, 2,'Friday');",
    "CREATE TABLE orders(id TEXT PRIMARY KEY, price REAL, _record_version INTEGER); INSERT INTO orders VALUES('1', 12, 2);",
  );
  const prepare = () => recoverColumn(before, after, "orders", "delivery", () => {});
  expect(prepare).toThrow(/Other record values changed/);
  after.exec("UPDATE orders SET price=10, _record_version=3");
  expect(prepare).toThrow(/Other record values changed/);
  after.exec("UPDATE orders SET _record_version=2");
  const recovery = prepare();
  after.exec("DELETE FROM orders");
  const session = after.createSession();
  try {
    after.exec("INSERT INTO orders VALUES('1',12,3)");
    expect(() => recovery.check(session.changeset())).toThrow(/reused/);
  } finally {
    session.close();
  }
});

const integer = (value: string) => ({ type: "integer" as const, value });

it("reports inserted, updated, deleted, and unchanged rows without exposing other tables", () => {
  const input = fixture(
    "CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT); INSERT INTO items VALUES(1,'same'),(2,'old'),(3,'gone'); CREATE TABLE secret(id INTEGER PRIMARY KEY,value TEXT); INSERT INTO secret VALUES(1,'hidden');",
    "CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT); INSERT INTO items VALUES(1,'same'),(2,'new'),(4,'added');",
  );
  const report = createMigrationPreviewReport({
    ...input,
    beforeTables: ["items"],
    afterTables: ["items"],
  });
  expect(report.tables).toEqual([
    {
      table: "items",
      beforeRows: 3,
      afterRows: 3,
      changedRows: 3,
      deletedRows: 1,
      beforeValues: { id: 3, value: 3 },
      afterValues: { id: 3, value: 3 },
      clearedValues: { id: 0, value: 0 },
      replacedValues: { id: 0, value: 1 },
    },
  ]);
  expect(report.bytes).toBe(readFileSync(input.path).length);
  expect(readMigrationPreviewReportPage({ path: input.path })).toEqual({
    changes: [
      {
        table: "items",
        kind: "update",
        key: { id: integer("2") },
        before: { id: integer("2"), value: "old" },
        after: { id: integer("2"), value: "new" },
      },
      {
        table: "items",
        kind: "delete",
        key: { id: integer("3") },
        before: { id: integer("3"), value: "gone" },
        after: null,
      },
      {
        table: "items",
        kind: "insert",
        key: { id: integer("4") },
        before: null,
        after: { id: integer("4"), value: "added" },
      },
    ],
    nextCursor: null,
  });
});

it("counts each column's values and the values kept records lose, leaving out empty text and missing values", () => {
  const input = fixture(
    "CREATE TABLE items(id INTEGER PRIMARY KEY,due TEXT,note TEXT,zero INTEGER); INSERT INTO items VALUES(1,'2026-01-01','a',0),(2,NULL,'',0),(3,'2026-02-01','b',NULL);",
    "CREATE TABLE items(id INTEGER PRIMARY KEY,note TEXT,zero INTEGER); INSERT INTO items VALUES(1,NULL,0),(2,'',0),(3,'b',NULL);",
  );
  const report = createMigrationPreviewReport({
    ...input,
    beforeTables: ["items"],
    afterTables: ["items"],
  });
  expect(report.tables).toMatchObject([
    {
      beforeValues: { id: 3, due: 2, note: 2, zero: 2 },
      afterValues: { id: 3, note: 1, zero: 2 },
      clearedValues: { id: 0, due: 2, note: 1, zero: 0 },
      replacedValues: { id: 0, due: 0, note: 0, zero: 0 },
    },
  ]);
});

it("counts replacedValues only when a populated cell changes to another populated value", () => {
  const input = fixture(
    "CREATE TABLE notes(id INTEGER PRIMARY KEY,body TEXT,tag TEXT); INSERT INTO notes VALUES(1,'secret','keep'),(2,'old',NULL),(3,'cleared','');",
    "CREATE TABLE notes(id INTEGER PRIMARY KEY,body TEXT,tag TEXT,extra TEXT); INSERT INTO notes VALUES(1,'redacted','keep','added'),(2,'new','filled',NULL),(3,NULL,'filled',NULL);",
  );
  const report = createMigrationPreviewReport({
    ...input,
    beforeTables: ["notes"],
    afterTables: ["notes"],
  });
  expect(report.tables).toMatchObject([
    {
      beforeValues: { id: 3, body: 3, tag: 1 },
      afterValues: { id: 3, body: 2, tag: 3, extra: 1 },
      clearedValues: { id: 0, body: 1, tag: 0 },
      replacedValues: { id: 0, body: 2, tag: 0 },
    },
  ]);
});

it("includes added and dropped tables and every value of added and dropped columns", () => {
  const input = fixture(
    "CREATE TABLE items(id INTEGER PRIMARY KEY,removed TEXT); INSERT INTO items VALUES(1,'old'); CREATE TABLE removed(id INTEGER PRIMARY KEY); INSERT INTO removed VALUES(9); CREATE TABLE empty_removed(id INTEGER PRIMARY KEY);",
    "CREATE TABLE items(id INTEGER PRIMARY KEY,added TEXT); INSERT INTO items VALUES(1,'new'); CREATE TABLE added(id INTEGER PRIMARY KEY); INSERT INTO added VALUES(8); CREATE TABLE empty_added(id INTEGER PRIMARY KEY);",
  );
  const report = createMigrationPreviewReport({
    ...input,
    beforeTables: ["items", "removed", "empty_removed"],
    afterTables: ["items", "added", "empty_added"],
  });
  expect(report.tables).toEqual([
    {
      table: "items",
      beforeRows: 1,
      afterRows: 1,
      changedRows: 1,
      deletedRows: 0,
      beforeValues: { id: 1, removed: 1 },
      afterValues: { id: 1, added: 1 },
      clearedValues: { id: 0, removed: 1 },
      replacedValues: { id: 0, removed: 0 },
    },
    {
      table: "removed",
      beforeRows: 1,
      afterRows: 0,
      changedRows: 1,
      deletedRows: 1,
      beforeValues: { id: 1 },
      afterValues: {},
      clearedValues: {},
      replacedValues: {},
    },
    {
      table: "empty_removed",
      beforeRows: 0,
      afterRows: 0,
      changedRows: 0,
      deletedRows: 0,
      beforeValues: { id: 0 },
      afterValues: {},
      clearedValues: {},
      replacedValues: {},
    },
    {
      table: "added",
      beforeRows: 0,
      afterRows: 1,
      changedRows: 1,
      deletedRows: 0,
      beforeValues: {},
      afterValues: { id: 1 },
      clearedValues: {},
      replacedValues: {},
    },
    {
      table: "empty_added",
      beforeRows: 0,
      afterRows: 0,
      changedRows: 0,
      deletedRows: 0,
      beforeValues: {},
      afterValues: { id: 0 },
      clearedValues: {},
      replacedValues: {},
    },
  ]);
  expect(readMigrationPreviewReportPage({ path: input.path }).changes).toMatchObject([
    {
      table: "items",
      kind: "update",
      before: { id: integer("1"), removed: "old" },
      after: { id: integer("1"), added: "new" },
    },
    { table: "removed", kind: "delete" },
    { table: "added", kind: "insert" },
  ]);
});

it("matches WITHOUT ROWID composite primary keys and includes generated values", () => {
  const schema =
    'CREATE TABLE "odd table"("first key" TEXT NOT NULL,second INTEGER NOT NULL,value TEXT,computed TEXT GENERATED ALWAYS AS (value || \'!\') VIRTUAL,PRIMARY KEY("first key",second)) WITHOUT ROWID;';
  const input = fixture(
    schema + "INSERT INTO 'odd table' VALUES('a',1,'old'),('a',2,'same');",
    schema + "INSERT INTO 'odd table' VALUES('a',1,'new'),('a',2,'same');",
  );
  createMigrationPreviewReport({
    ...input,
    beforeTables: ["odd table"],
    afterTables: ["odd table"],
  });
  expect(readMigrationPreviewReportPage({ path: input.path }).changes).toEqual([
    {
      table: "odd table",
      kind: "update",
      key: { "first key": "a", second: integer("1") },
      before: { "first key": "a", second: integer("1"), value: "old", computed: "old!" },
      after: { "first key": "a", second: integer("1"), value: "new", computed: "new!" },
    },
  ]);
});

it("preserves integers, blobs, floating numbers, nulls, and unusual column names", () => {
  const schema =
    'CREATE TABLE items(id INTEGER PRIMARY KEY,blob BLOB,number REAL,empty TEXT,"__proto__" TEXT);';
  const input = fixture(
    schema,
    schema + "INSERT INTO items VALUES(9223372036854775807,x'00ff8001',1.25,NULL,'safe');",
  );
  createMigrationPreviewReport({ ...input, beforeTables: ["items"], afterTables: ["items"] });
  const row = readMigrationPreviewReportPage({ path: input.path }).changes[0];
  expect(row.key.id).toEqual(integer("9223372036854775807"));
  expect(row.after).toEqual(
    JSON.parse(
      '{"id":{"type":"integer","value":"9223372036854775807"},"blob":{"type":"blob","base64":"AP+AAQ=="},"number":1.25,"empty":null,"__proto__":"safe"}',
    ),
  );
});

it("reports changed primary key definitions and collation-equivalent key values as deletion and insertion", () => {
  for (const [beforeSql, afterSql] of [
    [
      "CREATE TABLE items(id INTEGER PRIMARY KEY,value INTEGER); INSERT INTO items VALUES(1,2)",
      "CREATE TABLE items(id INTEGER,value INTEGER PRIMARY KEY); INSERT INTO items VALUES(1,2)",
    ],
    [
      "CREATE TABLE items(id TEXT NOT NULL PRIMARY KEY COLLATE NOCASE); INSERT INTO items VALUES('A')",
      "CREATE TABLE items(id TEXT NOT NULL PRIMARY KEY COLLATE NOCASE); INSERT INTO items VALUES('a')",
    ],
    [
      "CREATE TABLE items(id TEXT NOT NULL PRIMARY KEY COLLATE BINARY); INSERT INTO items VALUES('a')",
      "CREATE TABLE items(id TEXT NOT NULL PRIMARY KEY COLLATE NOCASE); INSERT INTO items VALUES('a')",
    ],
  ]) {
    const input = fixture(beforeSql, afterSql);
    createMigrationPreviewReport({ ...input, beforeTables: ["items"], afterTables: ["items"] });
    expect(
      readMigrationPreviewReportPage({ path: input.path }).changes.map((row) => row.kind),
    ).toEqual(["delete", "insert"]);
  }
});

it("pages by validated byte offsets without losing multibyte text or reading beyond the page byte limit", () => {
  const schema = "CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT);";
  const input = fixture(schema, schema);
  const insert = input.after.prepare("INSERT INTO items VALUES(?,?)");
  for (let index = 0; index < 205; index++) insert.run(index, "🐈".repeat(500));
  createMigrationPreviewReport({ ...input, beforeTables: ["items"], afterTables: ["items"] });
  const changes: MigrationPreviewChange[] = [];
  let after: string | undefined;
  do {
    const page = readMigrationPreviewReportPage({ path: input.path, after });
    expect(page.changes.length).toBeLessThanOrEqual(100);
    if (page.nextCursor)
      expect(Number(page.nextCursor) - Number(after ?? 0)).toBeLessThanOrEqual(256 * 1024);
    changes.push(...page.changes);
    after = page.nextCursor ?? undefined;
  } while (after);
  expect(changes).toHaveLength(205);
  expect(changes[204].after?.value).toBe("🐈".repeat(500));
  const first = readMigrationPreviewReportPage({ path: input.path, limit: 1 });
  expect(first.changes).toHaveLength(1);
  expect(
    readMigrationPreviewReportPage({ path: input.path, after: first.nextCursor!, limit: 1 })
      .changes[0].key.id,
  ).toEqual(integer("1"));
  for (const cursor of [
    "-1",
    "1",
    "01",
    "1.5",
    "9007199254740992",
    String(readFileSync(input.path).length + 1),
  ])
    expect(() => readMigrationPreviewReportPage({ path: input.path, after: cursor })).toThrow(
      "cursor",
    );
  for (const limit of [0, 101, 1.5])
    expect(() => readMigrationPreviewReportPage({ path: input.path, limit })).toThrow("1 to 100");
});

it("rejects oversized rows or reports and removes incomplete output without replacing an existing file", () => {
  const schema = "CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT);";
  const input = fixture(schema, schema);
  input.after.prepare("INSERT INTO items VALUES(1,?)").run("x".repeat(256 * 1024));
  expect(() =>
    createMigrationPreviewReport({ ...input, beforeTables: ["items"], afterTables: ["items"] }),
  ).toThrow("row exceeds");
  expect(existsSync(input.path)).toBe(false);
  input.after.exec("UPDATE items SET value='small'");
  expect(() =>
    createMigrationPreviewReport({
      ...input,
      beforeTables: ["items"],
      afterTables: ["items"],
      maxBytes: 1,
    }),
  ).toThrow(/byte allowance of 1 bytes\. It used \d+ bytes\./);
  expect(existsSync(input.path)).toBe(false);
  expect(() =>
    createMigrationPreviewReport({
      ...input,
      beforeTables: ["items"],
      afterTables: ["items"],
      maxBytes: 512 * 1024 * 1024 + 1,
    }),
  ).toThrow("byte allowance");
  writeFileSync(input.path, "preserved");
  expect(() =>
    createMigrationPreviewReport({ ...input, beforeTables: ["items"], afterTables: ["items"] }),
  ).toThrow();
  expect(readFileSync(input.path, "utf8")).toBe("preserved");
});

it("rejects an oversized source value before JavaScript materializes the row", () => {
  const schema = "CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT);";
  const input = fixture(schema, schema);
  input.after.prepare("INSERT INTO items VALUES(1,?)").run("x".repeat(128 * 1024 + 1));
  expect(() =>
    createMigrationPreviewReport({ ...input, beforeTables: ["items"], afterTables: ["items"] }),
  ).toThrow(/source row exceeds 128 KiB \(131072 bytes\)\. It used 131074 bytes\./);
  expect(existsSync(input.path)).toBe(false);
  input.before.prepare("INSERT INTO items VALUES(1,?)").run("x".repeat(128 * 1024 + 1));
  expect(() =>
    createMigrationPreviewReport({ ...input, beforeTables: ["items"], afterTables: ["items"] }),
  ).toThrow(/source row exceeds 128 KiB \(131072 bytes\)\. It used 131074 bytes\./);
  expect(existsSync(input.path)).toBe(false);
  const combined = fixture(
    "CREATE TABLE items(id INTEGER PRIMARY KEY,a BLOB,b BLOB)",
    "CREATE TABLE items(id INTEGER PRIMARY KEY,a BLOB,b BLOB); INSERT INTO items VALUES(1,zeroblob(65536),zeroblob(65536))",
  );
  expect(() =>
    createMigrationPreviewReport({ ...combined, beforeTables: ["items"], afterTables: ["items"] }),
  ).toThrow(/source row exceeds 128 KiB \(131072 bytes\)\. It used 131073 bytes\./);
});

it("reads an empty report and rejects truncated JSONL instead of silently omitting its last row", () => {
  const input = fixture(
    "CREATE TABLE items(id INTEGER PRIMARY KEY)",
    "CREATE TABLE items(id INTEGER PRIMARY KEY)",
  );
  expect(
    createMigrationPreviewReport({ ...input, beforeTables: ["items"], afterTables: ["items"] })
      .bytes,
  ).toBe(0);
  expect(readMigrationPreviewReportPage({ path: input.path })).toEqual({
    changes: [],
    nextCursor: null,
  });
  writeFileSync(input.path, '{}\n{"unfinished":');
  expect(() => readMigrationPreviewReportPage({ path: input.path })).toThrow("Incomplete");
});

it("allows a record exactly at the page byte limit and continues at its following record", () => {
  const schema = "CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT);";
  const input = fixture(schema, schema);
  const empty: MigrationPreviewChange = {
    table: "items",
    kind: "insert",
    key: { id: integer("1") },
    before: null,
    after: { id: integer("1"), value: "" },
  };
  const encodedBytes = 256 * 1024 - Buffer.byteLength(`${JSON.stringify(empty)}\n`);
  const payload = "\0".repeat(Math.floor(encodedBytes / 6)) + "x".repeat(encodedBytes % 6);
  input.after.prepare("INSERT INTO items VALUES(?,?)").run(1, payload);
  input.after.prepare("INSERT INTO items VALUES(?,?)").run(2, "next");
  createMigrationPreviewReport({ ...input, beforeTables: ["items"], afterTables: ["items"] });
  const first = readMigrationPreviewReportPage({ path: input.path });
  expect(first.changes).toHaveLength(1);
  expect(first.nextCursor).toBe(String(256 * 1024));
  const second = readMigrationPreviewReportPage({ path: input.path, after: first.nextCursor! });
  expect(second.changes[0].after?.value).toBe("next");
  expect(second.nextCursor).toBeNull();
});

it("rejects implicit row identities and values that JSON cannot preserve", () => {
  const noPrimary = fixture("CREATE TABLE items(value TEXT)", "CREATE TABLE items(value TEXT)");
  expect(() =>
    createMigrationPreviewReport({ ...noPrimary, beforeTables: ["items"], afterTables: ["items"] }),
  ).toThrow("declared primary keys");
  expect(existsSync(noPrimary.path)).toBe(false);
  const infinite = fixture(
    "CREATE TABLE items(id INTEGER PRIMARY KEY,value REAL)",
    "CREATE TABLE items(id INTEGER PRIMARY KEY,value REAL); INSERT INTO items VALUES(1,1e999)",
  );
  expect(() =>
    createMigrationPreviewReport({ ...infinite, beforeTables: ["items"], afterTables: ["items"] }),
  ).toThrow("non-finite");
  expect(existsSync(infinite.path)).toBe(false);
});
