import { DatabaseSync } from "node:sqlite";
import { generateDatasetOperations } from "@dohc/security-contract/dataset-operations";
import { generateDatasetSchema } from "@dohc/security-contract/dataset-schema";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import { supportsDatasetSort } from "@dohc/security-contract/dataset-sort";
import { describe, expect, it, vi } from "vitest";
import viewCasesJson from "../../../crates/dohc-engine-domain/tests/fixtures/collection-view-cases.json";
import { compileDatasetOperations } from "./dataset-compiler.ts";
import { evaluate } from "./guest.ts";
import { DEFAULT_LIMITS } from "./protocol.ts";

// The generated Data read held to the shared View cases. Each Document record is a row whose key is its place in
// path order, so ties broken by key ascend as ties broken by path do.

type Paths = string[];
interface Case {
  name: string;
  expectedPaths: Paths;
  data?: { because: string; expectedPaths?: Paths };
}
interface ViewCases {
  records: Array<{ path: string; values: Record<string, unknown> }>;
  sorts: Array<Case & { sort: Array<{ field: string; direction: "asc" | "desc" }> }>;
  searches: Array<Case & { search: string }>;
  filters: Array<Case & { filter: { field: string; operator: string; value: unknown } }>;
}
const cases = viewCasesJson as unknown as ViewCases;

const id = (number: number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const columns = [
  { name: "title", type: "text" },
  { name: "status", type: "select", options: ["Planned", "Active", "Done"] },
  { name: "estimate", type: "number" },
  { name: "due", type: "date" },
  { name: "tags", type: "multi-select", options: ["urgent", "later"] },
  { name: "link", type: "url" },
] as const;
const fieldId = (name: string) => id(10 + columns.findIndex((column) => column.name === name));
const definition: DatasetDefinition = {
  formatVersion: 1,
  datasetId: id(1),
  name: "View cases",
  schemaPath: "views/schema.sql",
  operationsPath: "views/operations.js",
  tables: [
    {
      tableId: id(2),
      name: "Views",
      sqlName: "views",
      primaryKey: "key",
      fields: [
        {
          fieldId: id(3),
          name: "Key",
          sqlColumn: "key",
          type: "number",
          required: true,
          unique: true,
        },
        ...columns.map((column) => ({
          fieldId: fieldId(column.name),
          name: column.name,
          sqlColumn: column.name,
          type: column.type,
          required: false,
          unique: false,
          ...("options" in column ? { options: [...column.options] } : {}),
        })),
      ],
    },
  ],
  operations: [
    {
      operationId: id(4),
      name: "read",
      label: "Read",
      tableId: id(2),
      kind: "read",
      access: "owner",
      readOnly: true,
      fieldIds: [id(3), ...columns.map((column) => fieldId(column.name))],
    },
  ],
};

function database(schema?: string) {
  const db = new DatabaseSync(":memory:");
  db.exec(
    schema ??
      `CREATE TABLE views(key INTEGER PRIMARY KEY NOT NULL, ${columns.map((column) => `${column.name} ${column.type === "number" ? "REAL" : "TEXT"}`).join(", ")}, _record_version INTEGER NOT NULL DEFAULT 1);`,
  );
  const insert = db.prepare(
    `INSERT INTO views(key, ${columns.map((column) => column.name).join(", ")}) VALUES (?, ${columns.map(() => "?").join(", ")})`,
  );
  cases.records.forEach((record, index) =>
    insert.run(
      index + 1,
      ...columns.map((column) => {
        const value = record.values[column.name];
        return value === undefined
          ? null
          : Array.isArray(value)
            ? JSON.stringify(value)
            : (value as string | number);
      }),
    ),
  );
  return db;
}

async function read(
  db: DatabaseSync,
  source: string,
  input: Record<string, unknown>,
  persistentConnection: boolean,
) {
  const request = {
    tables: ["views"],
    source,
    operation: "read",
    callerJson: '{"kind":"owner"}',
    inputJson: JSON.stringify(input),
    nowMs: 1000,
    requestId: "page",
    secret: "",
    readOnly: true,
    files: [],
    limits: DEFAULT_LIMITS,
  };
  try {
    return await evaluate(db, request, { persistentConnection });
  } finally {
    db.setAuthorizer(null);
  }
}

/** Every page of a read, two rows at a time, so each case crosses cursors. */
async function readPaths(
  db: DatabaseSync,
  input: Record<string, unknown>,
  persistentConnection = false,
): Promise<Paths> {
  const paths: Paths = [];
  let after: unknown;
  for (;;) {
    const result = await read(
      db,
      generateDatasetOperations(definition),
      { ...input, limit: 2, ...(after ? { after } : {}) },
      persistentConnection,
    );
    const page = JSON.parse(result.resultJson) as {
      rows: Array<{ id: number }>;
      nextCursor: unknown;
    };
    paths.push(...page.rows.map((row) => cases.records[row.id - 1]!.path));
    if (!page.nextCursor) return paths;
    after = page.nextCursor;
  }
}

const expected = ({ expectedPaths, data }: Case) => data?.expectedPaths ?? expectedPaths;
const applies = ({ data }: Case) => !data || data.expectedPaths !== undefined;

describe("the generated Data read on the shared View cases", () => {
  const board = structuredClone(definition);
  const groupBy = fieldId("title");
  board.tables[0]!.fields = board.tables[0]!.fields.filter(
    (field) => field.fieldId === id(3) || field.fieldId === groupBy,
  );
  board.operations[0]!.fieldIds = [id(3), groupBy];
  const boardSchema = generateDatasetSchema(board);
  const boardSource = generateDatasetOperations(board);
  const readGroups = (
    db: DatabaseSync,
    input: Record<string, unknown> = {},
    source = boardSource,
  ) => read(db, source, { groupBy, limit: 3, ...input }, true);

  it("seeks distinct first-page groups, counting blanks and the lookahead once", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(boardSchema + "BEGIN");
      const insert = db.prepare("INSERT INTO views(key,title) VALUES (?,?)");
      [null, "a", "", null, "A", "雪", "A"].forEach((title, i) => insert.run(i + 1, title));
      const prepare = vi.spyOn(db, "prepare");
      const compiled = await compileDatasetOperations(boardSource, board.operationsPath);
      const first = await readGroups(db, {}, compiled);
      expect(JSON.parse(first.resultJson)).toEqual({
        groupBy,
        groups: [null, "", "A"],
        nextGroupCursor: { value: "A" },
      });
      expect(first.metrics).toEqual({ statementCount: 1, rowsRead: 4 });
      const sql = prepare.mock.calls.at(-1)![0];
      const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all(4);
      expect(plan.map((row) => row.detail).join("\n")).toMatch(
        /SEARCH views USING COVERING INDEX .*\(title>\?\)/,
      );
      expect(await readGroups(db)).toEqual(first);
      expect(prepare.mock.calls.at(-1)![0]).toBe(sql);
      for (const input of [
        { groupAfter: { value: null } },
        { groupAfter: { value: "A" } },
        { search: "a" },
        { filters: [{ fieldId: groupBy, value: "a" }] },
      ]) {
        await readGroups(db, input);
        expect(prepare.mock.calls.at(-1)![0]).toMatch(/^SELECT DISTINCT /);
      }
      db.exec("DELETE FROM views");
      expect(JSON.parse((await readGroups(db)).resultJson).groups).toEqual([]);
      insert.run(1, null);
      expect(JSON.parse((await readGroups(db)).resultJson).groups).toEqual([null]);
    } finally {
      db.close();
    }
  });

  it.each([
    boardSchema.split("CREATE INDEX")[0],
    boardSchema.replace('"title" TEXT', '"title" TEXT COLLATE NOCASE'),
    boardSchema.replace('"title" TEXT', '"title" ANY'),
    boardSchema.replace('"title" TEXT', '"title" REAL'),
    boardSchema.replace(") STRICT;", ");"),
  ])("keeps DISTINCT outside the generated group index and table shape %#", async (schema) => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(schema + "BEGIN");
      const prepare = vi.spyOn(db, "prepare");
      await readGroups(db);
      expect(prepare.mock.calls.at(-1)![0]).toMatch(/^SELECT DISTINCT /);
    } finally {
      db.close();
    }
  });

  it.each(["asc", "desc"])(
    "seeks past blank dates and fills the same page with dated rows (%s)",
    async (direction) => {
      const db = database(generateDatasetSchema(definition));
      try {
        // Three blanks put the boundary halfway through the second page.
        db.exec("UPDATE views SET due='2026-11-01' WHERE key=5; BEGIN");
        const input = { sort: { fieldId: fieldId("due"), direction } };
        const prepare = vi.spyOn(db, "prepare");
        const expected = await readPaths(db, input);
        expect(prepare.mock.calls.some(([sql]) => sql.includes("UNION ALL"))).toBe(false);
        prepare.mockClear();
        expect(await readPaths(db, input, true)).toEqual(expected);
        const pages = prepare.mock.calls
          .map(([sql]) => sql)
          .filter((sql) => sql.includes("UNION ALL"));
        expect(pages).toHaveLength(1);
        const plan = db.prepare(`EXPLAIN QUERY PLAN ${pages[0]}`).all();
        expect(plan.map((row) => row.detail).join("\n")).not.toMatch(/SCAN views|TEMP B-TREE/);
        prepare.mockClear();
        await readPaths(db, { ...input, group: { fieldId: fieldId("due"), value: null } }, true);
        expect(prepare.mock.calls.some(([sql]) => sql.includes("UNION ALL"))).toBe(false);
      } finally {
        db.close();
      }
    },
  );

  it.each(["", '("due","key") WHERE "due" IS NULL', '("key","due")'])(
    "keeps the original cursor without the full date index (%s)",
    async (keys) => {
      const db = database();
      try {
        if (keys)
          db.exec(`CREATE INDEX "idx_${fieldId("due").replaceAll("-", "")}" ON "views" ${keys}`);
        db.exec("BEGIN");
        const prepare = vi.spyOn(db, "prepare");
        await readPaths(db, { sort: { fieldId: fieldId("due"), direction: "asc" } }, true);
        expect(prepare.mock.calls.some(([sql]) => sql.includes('"due" IS NOT NULL OR'))).toBe(true);
      } finally {
        db.close();
      }
    },
  );

  for (const sorted of cases.sorts.filter(applies))
    it(`sorts: ${sorted.name}`, async () => {
      const db = database();
      try {
        const [{ field, direction }] = sorted.sort as [(typeof sorted.sort)[0]];
        expect(await readPaths(db, { sort: { fieldId: fieldId(field), direction } })).toEqual(
          expected(sorted),
        );
      } finally {
        db.close();
      }
    });

  for (const searched of cases.searches.filter(applies))
    it(`searches: ${searched.name}`, async () => {
      const db = database();
      try {
        // A surface trims the search and sends none when nothing is left, as it does for a Document List.
        const search = searched.search.trim();
        expect(await readPaths(db, search ? { search } : {})).toEqual(expected(searched));
      } finally {
        db.close();
      }
    });

  for (const filtered of cases.filters.filter(applies))
    it(`filters: ${filtered.name}`, async () => {
      const db = database();
      try {
        expect(filtered.filter.operator).toBe("equals");
        expect(
          await readPaths(db, {
            filters: [{ fieldId: fieldId(filtered.filter.field), value: filtered.filter.value }],
          }),
        ).toEqual(expected(filtered));
      } finally {
        db.close();
      }
    });

  it("sorts by every field the shared rule offers, and refuses the rest", async () => {
    const db = database();
    try {
      for (const column of columns) {
        const read = readPaths(db, { sort: { fieldId: fieldId(column.name), direction: "asc" } });
        if (supportsDatasetSort(column)) await expect(read, column.name).resolves.toHaveLength(6);
        else await expect(read, column.name).rejects.toThrow();
      }
    } finally {
      db.close();
    }
  });
});
