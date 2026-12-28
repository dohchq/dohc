import { DatabaseSync } from "node:sqlite";
import { parseDatasetDefinition } from "@dohc/security-contract/dataset";
import { generateDatasetOperations } from "@dohc/security-contract/dataset-operations";
import { generateDatasetSchema } from "@dohc/security-contract/dataset-schema";
import { expect, it, vi } from "vitest";
import { matchesGeneratedCollection } from "./dataset-sources.ts";
import { evaluate } from "./guest.ts";
import { DEFAULT_LIMITS, type RuntimeLimits } from "./protocol.ts";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const definition = parseDatasetDefinition({
  formatVersion: 1,
  datasetId: id(1),
  name: "Tickets",
  schemaPath: "schema.sql",
  operationsPath: "operations.js",
  tables: [
    {
      tableId: id(2),
      name: "Tickets",
      sqlName: "tickets",
      primaryKey: "key",
      fields: ["key", "title", "team"].map((name, i) => ({
        fieldId: id(i + 4),
        name,
        sqlColumn: name,
        type: i === 2 ? "number" : "text",
        required: !i,
        unique: !i,
      })),
    },
  ],
  operations: [
    {
      operationId: id(3),
      name: "read",
      label: "Read",
      tableId: id(2),
      kind: "read",
      access: "owner",
      readOnly: true,
      fieldIds: [id(4), id(5), id(6)],
    },
  ],
});
const source = generateDatasetOperations(definition);
const schema = generateDatasetSchema(definition);

it("requires the complete generated operations and schema before planning a sorted Board page", () => {
  expect(matchesGeneratedCollection(source, schema)).toBe(true);
  expect(matchesGeneratedCollection(source + "\n// edited", schema)).toBe(false);
  expect(
    matchesGeneratedCollection(
      source,
      schema.replace('"title" TEXT', '"title" TEXT COLLATE NOCASE'),
    ),
  ).toBe(false);
  expect(
    matchesGeneratedCollection(source, schema.replace("NOT NULL PRIMARY KEY", "PRIMARY KEY")),
  ).toBe(false);
});

it("keeps the generated rows, cursor, limits and grants on both sorted Board plans", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    // The null team fills the sorted prefix. Team 1.5 has enough rows but comes later.
    db.exec(`${schema}
      WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<5000)
      INSERT INTO tickets(key,title,team)
      SELECT printf('%05d',i), CASE WHEN i%2=0 THEN NULL ELSE '雪' END,
             CASE WHEN i>2500 THEN 1.5 END FROM seq;
      BEGIN; PRAGMA query_only=ON;`);
    const prepare = vi.spyOn(db, "prepare");
    const run = async (
      input: object,
      optimize: boolean,
      limits: Partial<RuntimeLimits> = {},
      tables = ["tickets"],
    ) => {
      try {
        return await evaluate(
          db,
          {
            source,
            tables,
            operation: "read",
            callerJson: '{"kind":"owner"}',
            inputJson: JSON.stringify(input),
            readOnly: true,
            nowMs: 1,
            requestId: "page",
            secret: "",
            files: [],
            limits: { ...DEFAULT_LIMITS, statements: 1, ...limits },
          },
          {
            persistentConnection: true,
            schemaTables: ["tickets"],
            isGeneratedBoardRead: () => optimize,
          },
        );
      } finally {
        db.setAuthorizer(null);
      }
    };
    const page = (value: number | null, direction = "asc") => ({
      limit: 50,
      group: { fieldId: id(6), value },
      sort: { fieldId: id(5), direction },
    });
    for (const input of [page(null), page(1.5), page(1.5, "desc"), page(7)]) {
      const original = await run(input, false);
      expect(await run(input, true)).toEqual(original);
      expect(prepare.mock.calls.at(-1)?.[0]).toContain("dohc_plan");
    }
    for (const input of [
      { ...page(null), search: "雪" },
      { ...page(null), limit: 30 },
    ]) {
      await run(input, true);
      expect(prepare.mock.calls.at(-1)?.[0]).not.toContain("dohc_plan");
    }
    for (const limits of [{ queryRows: 50 }, { queryBytes: 100 }]) {
      const error = await run(page(null), false, limits).catch((cause: Error) => cause);
      expect(error).toBeInstanceOf(Error);
      await expect(run(page(null), true, limits)).rejects.toEqual(error);
    }
    await expect(run(page(null), true, {}, [])).rejects.toMatchObject({
      refusal: { code: "sql_not_allowed" },
    });
  } finally {
    db.close();
  }
});
