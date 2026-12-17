import { DatabaseSync } from "node:sqlite";
import { generateDatasetOperations } from "@dohc/security-contract/dataset-operations";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import { supportsDatasetSort } from "@dohc/security-contract/dataset-sort";
import { describe, expect, it } from "vitest";
import viewCasesJson from "../../../crates/dohc-engine-domain/tests/fixtures/collection-view-cases.json";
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

function database() {
  const db = new DatabaseSync(":memory:");
  db.exec(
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

/** Every page of a read, two rows at a time, so each case crosses cursors. */
async function readPaths(db: DatabaseSync, input: Record<string, unknown>): Promise<Paths> {
  const paths: Paths = [];
  let after: unknown;
  for (;;) {
    const result = await evaluate(db, {
      tables: ["views"],
      source: generateDatasetOperations(definition),
      operation: "read",
      callerJson: '{"kind":"owner"}',
      inputJson: JSON.stringify({ ...input, limit: 2, ...(after ? { after } : {}) }),
      nowMs: 1000,
      requestId: "page",
      secret: "",
      readOnly: true,
      files: [],
      limits: DEFAULT_LIMITS,
    });
    db.setAuthorizer(null);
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
