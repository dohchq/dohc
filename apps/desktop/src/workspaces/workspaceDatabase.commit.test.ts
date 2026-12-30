import { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { editDatabaseAtPath, readDatabaseSnapshotAtPath } from "./workspaceDatabaseCore";
import type { DatabaseOperationInput } from "./workspaceDatabaseTypes";
import { createTestScratch } from "./testTemp";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open) };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(fs.open).mockReset();
});

async function fixture({ shadowRowId = false } = {}) {
  const root = await createTestScratch("dohc-database-commit-");
  const absolutePath = join(root, "data.sqlite");
  const db = new DatabaseSync(absolutePath);
  try {
    const shadow = shadowRowId ? ", rowid INTEGER DEFAULT 7" : "";
    db.exec(`PRAGMA journal_mode=DELETE;
      CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT${shadow});
      INSERT INTO items (id) VALUES (1),(2),(3),(4)`);
  } finally {
    db.close();
  }
  const logPath = join(root, "operations.jsonl");
  const storageIdentity = await fs.lstat(root, { bigint: true });
  const inputFor = (rowId: number) => ({
    absolutePath,
    resultPath: "data.sqlite",
    logPath,
    statePath: join(root, "state.sqlite"),
    storageIdentity,
    edit: {
      table: "items",
      op: "update",
      pkColumn: "id",
      rowId,
      payload: { value: `café ${rowId}` },
    } as const,
    operation: {
      operationId: `update-${rowId}`,
      databasePath: "data.sqlite",
      table: "items",
      op: "update",
      rowId: String(rowId),
      payload: { value: `café ${rowId}` },
      appliedAt: rowId,
      author: { kind: "user", userId: "local" },
    } as const,
  });
  await editDatabaseAtPath(inputFor(1));
  await editDatabaseAtPath(inputFor(2));
  const prefix = await fs.readFile(logPath, "utf8");
  const rows = () => {
    const reader = new DatabaseSync(absolutePath, { readOnly: true });
    try {
      return reader.prepare("SELECT * FROM items ORDER BY id").all();
    } finally {
      reader.close();
    }
  };
  return { input: inputFor(3), inputFor, prefix, rows };
}

const committedRows = [
  { id: 1, value: "café 1" },
  { id: 2, value: "café 2" },
  { id: 3, value: null },
  { id: 4, value: null },
];

it("keeps exact 64-bit integers and distinguishes previews from literal text", async () => {
  const { input } = await fixture();
  const db = new DatabaseSync(input.absolutePath);
  try {
    db.exec("CREATE TABLE samples (n INTEGER, raw BLOB, label TEXT, note TEXT)");
    db.prepare("INSERT INTO samples VALUES (9007199254740993, X'FF', '<blob 1 bytes>', ?)").run(
      "x".repeat(5004),
    );
  } finally {
    db.close();
  }
  const view = readDatabaseSnapshotAtPath(input.absolutePath, input.resultPath);
  expect(view.tables.find((table) => table.name === "samples")?.rows[0]).toMatchObject({
    n: { preview: "9007199254740993" },
    raw: { preview: "<blob 1 bytes>" },
    label: "<blob 1 bytes>",
    note: { preview: "x".repeat(4096) + "…" },
  });
});

it.each([
  ["UTF-8", "80", "EFBFBD"],
  ["UTF-16le", "00D86100", "00D861DC"],
])("marks only the lossy %s primary key as a preview", async (encoding, invalid, valid) => {
  const path = join(await createTestScratch("dohc-text-key-"), "data.sqlite");
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA encoding='${encoding}';
      CREATE TABLE pairs (k TEXT PRIMARY KEY, v) WITHOUT ROWID;
      INSERT INTO pairs VALUES (CAST(X'${invalid}' AS TEXT), 1), (CAST(X'${valid}' AS TEXT), 2)`);
    const rows = readDatabaseSnapshotAtPath(path, "data.sqlite").tables[0]!.rows;
    const exact = rows.find((row) => row.v === 2)!.k;
    expect(typeof exact).toBe("string");
    expect(rows.find((row) => row.v === 1)!.k).toEqual({ preview: exact });
  } finally {
    db.close();
  }
});

it("uses an unshadowed row key even when a generated column takes the old alias", async () => {
  const { input } = await fixture();
  const db = new DatabaseSync(input.absolutePath);
  try {
    db.exec(`CREATE TABLE samples (id INTEGER PRIMARY KEY, rowid INTEGER, value,
      __dohc_rowid INTEGER GENERATED ALWAYS AS (3-id));
      INSERT INTO samples VALUES (1, 7, 12), (2, 7, 34);`);
    const view = readDatabaseSnapshotAtPath(input.absolutePath, input.resultPath);
    const table = view.tables.find((t) => t.name === "samples")!;
    expect(table.rowIdColumn).toBe("_rowid_");
    const rowId = table.rows[0]![table.rowIdColumn!] as number;
    const payload = { value: 56 };
    await editDatabaseAtPath({
      ...input,
      edit: { table: table.name, op: "update", pkColumn: table.rowIdColumn!, rowId, payload },
      operation: { ...input.operation, table: table.name, rowId: String(rowId), payload },
    });
    expect(
      db.prepare("SELECT value, typeof(value) AS kind FROM samples ORDER BY id").all(),
    ).toEqual([
      { value: 56, kind: "integer" },
      { value: 34, kind: "integer" },
    ]);
  } finally {
    db.close();
  }
});

it.each([7, 8])(
  "rolls back and records nothing if rowid %i matches multiple or missing rows",
  async (rowId) => {
    const { input, prefix } = await fixture({ shadowRowId: true });
    const db = new DatabaseSync(input.absolutePath);
    try {
      const payload = { value: "changed" };
      await expect(
        editDatabaseAtPath({
          ...input,
          edit: { table: "items", op: "update", pkColumn: "rowid", rowId, payload },
          operation: { ...input.operation, op: "update", rowId: String(rowId), payload },
        }),
      ).rejects.toThrow(/exactly one row/);
      expect(db.prepare("SELECT id, value FROM items ORDER BY id").all()).toEqual(committedRows);
      expect(await fs.readFile(input.logPath, "utf8")).toBe(prefix);
    } finally {
      db.close();
    }
  },
);

async function expectAppended(
  logPath: string,
  prefix: string,
  operation: DatabaseOperationInput,
  version: number,
) {
  const log = await fs.readFile(logPath, "utf8");
  expect(log.slice(0, prefix.length)).toBe(prefix);
  expect(JSON.parse(log.slice(prefix.length))).toEqual({
    ...operation,
    version,
    pkColumn: "id",
    rowIdType: "number",
  });
}

it("removes a real busy-COMMIT append, keeps committed lines, and gives the next edit v+1", async () => {
  const { input, inputFor, prefix, rows } = await fixture();
  const reader = new DatabaseSync(input.absolutePath);
  try {
    reader.exec("BEGIN");
    expect(reader.prepare("SELECT * FROM items ORDER BY id").all()).toEqual(committedRows);
    await expect(editDatabaseAtPath(input)).rejects.toThrow(/database is locked/);
    reader.exec("ROLLBACK");
    expect(rows()).toEqual(committedRows);
    expect(await fs.readFile(input.logPath, "utf8")).toBe(prefix);

    const later = inputFor(4);
    const result = await editDatabaseAtPath(later);
    expect(result.version).toBe(4);
    expect(rows()).toEqual(committedRows.with(3, { id: 4, value: "café 4" }));
    await expectAppended(input.logPath, prefix, later.operation, 4);
  } finally {
    reader.close();
  }
});

it("restores the committed prefix after a partial append failure", async () => {
  const { input, prefix, rows } = await fixture();
  const originalError = new Error("partial append failed");
  const open = fs.open;
  vi.mocked(fs.open).mockImplementationOnce(async (...args: Parameters<typeof fs.open>) => {
    const handle = await open(...args);
    const append = handle.appendFile.bind(handle);
    vi.spyOn(handle, "appendFile").mockImplementationOnce(async (line) => {
      // Cut inside the multibyte payload to exercise byte-based tail matching.
      const bytes = Buffer.from(String(line));
      await append(bytes.subarray(0, bytes.indexOf(Buffer.from("é")) + 1));
      throw originalError;
    });
    return handle;
  });
  await expect(editDatabaseAtPath(input)).rejects.toBe(originalError);
  expect(rows()).toEqual(committedRows);
  expect(await fs.readFile(input.logPath, "utf8")).toBe(prefix);
});
