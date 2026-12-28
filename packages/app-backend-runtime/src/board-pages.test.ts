import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseDatasetDefinition } from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import { generateDatasetOperations } from "@dohc/security-contract/dataset-operations";
import { generateDatasetSchema } from "@dohc/security-contract/dataset-schema";
import { expect, it, vi } from "vitest";
import { compileDatasetOperations } from "./dataset-compiler.ts";
import { createDatasetHost } from "./dataset-host.ts";
import { createDatasetJournal } from "./journal.ts";
import { privateFolder } from "./private-folder.test-helper.ts";
import { createDatasetSupervisor } from "./supervisor.ts";
import { transactions } from "./transaction.test-helper.ts";
import { evaluate } from "./guest.ts";
import { DEFAULT_LIMITS, type RuntimeLimits } from "./protocol.ts";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const tickets = (columns: string[]) =>
  parseDatasetDefinition({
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
        primaryKey: columns[0],
        fields: columns.map((name, i) => ({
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
        fieldIds: columns.map((_, i) => id(i + 4)),
      },
    ],
  });
const definition = tickets(["key", "title", "team"]);
const source = generateDatasetOperations(definition);
const schema = generateDatasetSchema(definition);

it.each([
  ["js", source, schema, true],
  ["ts", source, schema, true],
  // The compiler strips this comment. Approval still distinguishes the edited source.
  ["js", source + "\n// edited", schema, false],
  ["ts", source, schema.replace('"title" TEXT', '"title" TEXT COLLATE NOCASE'), false],
] as const)(
  "checks approved %s rules before planning compiled Board reads (%#)",
  async (ext, operationSource, schemaSql, generated) => {
    const directory = await mkdtemp(join(tmpdir(), "dohc-board-"));
    const entryPath = join(directory, "worker.mjs");
    // Observe SQLite in the real worker without changing the guest's query or its metrics.
    await writeFile(
      entryPath,
      `
    import { DatabaseSync } from "node:sqlite";
    import { appendFileSync } from "node:fs";
    const prepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function(sql) {
      if (sql.includes("dohc_groups")) appendFileSync("plans", "groups ");
      else if (sql.includes("NULLS FIRST")) appendFileSync("plans", sql.includes("dohc_plan") ? "bounded " : "original ");
      return prepare.call(this, sql);
    };
    await import(${JSON.stringify(new URL("../dist/persistent-child.mjs", import.meta.url).href)});
  `,
    );
    const db = new DatabaseSync(":memory:");
    const transaction = transactions(db);
    const journal = createDatasetJournal({ db, transaction });
    const supervisor = await createDatasetSupervisor({
      journal,
      directory: privateFolder(join(directory, "workers")),
      runtime: { entryPath },
    });
    try {
      const host = createDatasetHost<string>({
        db,
        transaction,
        journal,
        supervisor,
        compileOperations: compileDatasetOperations,
        resolveAuthority: () => ({
          principalKey: "owner",
          caller: { kind: "owner", userId: "owner" },
        }),
      });
      const scope = { workspaceId: "workspace", datasetId: definition.datasetId };
      const revision = describeDatasetRevision({
        definition: { ...definition, operationsPath: `operations.${ext}` },
        revision: 1,
        operationSource,
        schemaSql,
      });
      await host.activate("owner", {
        workspaceId: scope.workspaceId,
        revision,
        operationSource,
        schemaSql,
      });
      const compiled = journal.head(scope, () => {}).source;
      expect(compiled).not.toEqual(operationSource);
      const input = {
        limit: 50,
        group: { fieldId: id(6), value: null },
        sort: { fieldId: id(5), direction: "asc" },
      };
      const read = (page: object = input) =>
        host.invoke("owner", {
          ...scope,
          revision: 1,
          revisionSha256: revision.revisionSha256,
          operationId: id(3),
          input: page,
          idempotencyKey: crypto.randomUUID(),
        });
      const override = () =>
        supervisor.invoke({
          scope,
          tables: ["tickets"],
          operation: "read",
          input,
          source: compiled + "\n// override",
          caller: { kind: "owner" },
          callerKey: "owner",
          readOnly: true,
          idempotencyKey: crypto.randomUUID(),
          payloadSha256: "0".repeat(64),
          authorize() {},
        });
      await override();
      if (generated) await read({ groupBy: id(5), limit: 8 });
      const first = await read();
      expect(await read()).toEqual(first);
      await override();
      expect(await read()).toEqual(first);
      const plan = generated ? "bounded" : "original";
      expect((await readFile(join(directory, "plans"), "utf8")).trim().split(" ")).toEqual([
        "original",
        ...(generated ? ["groups"] : []),
        plan,
        plan,
        "original",
        plan,
      ]);
    } finally {
      await supervisor.close();
      db.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
    }
  },
);

it.each([
  { columns: ["key", "title", "team"], bounded: true },
  { columns: ["TRUE", "title", "team"], bounded: false },
  { columns: ["key", "fAlSe", "team"], bounded: false },
  { columns: ["key", "title", "true"], bounded: false },
  { columns: ["key", "title", "team", "False"], bounded: false },
])(
  "keeps sorted Board rows, cursor, limits and grants for $columns",
  async ({ columns, bounded }) => {
    const rules = tickets(columns);
    const compiled = await compileDatasetOperations(
      generateDatasetOperations(rules),
      rules.operationsPath,
    );
    const db = new DatabaseSync(":memory:");
    try {
      // The null team fills the sorted prefix. Team 1.5 has enough rows but comes later.
      db.exec(`${generateDatasetSchema(rules)}
      WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<5000)
      INSERT INTO tickets(${columns.map((name) => `"${name}"`).join(",")})
      SELECT printf('%05d',i), CASE WHEN i%2=0 THEN NULL ELSE '雪' END,
             CASE WHEN i>2500 THEN 1.5 END${columns.length === 4 ? ", 'extra'" : ""} FROM seq;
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
              source: compiled,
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
              generatedBoardRead: optimize,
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
        expect(prepare.mock.calls.at(-1)?.[0].includes("dohc_plan")).toBe(bounded);
      }
      for (const input of [
        { ...page(null), search: "雪" },
        { ...page(null), limit: 30 },
        { ...page(null), filters: [{ fieldId: id(5), value: null }] },
        { ...page(null), after: { id: "00010", value: null } },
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
  },
);
