import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { createSqliteEngine } from "./sqliteEngine";

// Open the materialized bytes as a real SQLite file and read a table back.
async function readTable(bytes: Uint8Array, table: string) {
  const dir = await mkdtemp(join(tmpdir(), "dohc-import-test-"));
  const file = join(dir, "database.sqlite");
  await writeFile(file, bytes);
  const db = new DatabaseSync(file);
  try {
    return db.prepare(`SELECT * FROM "${table}" ORDER BY id`).all();
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
}

describe("sqlite worker data imports", () => {
  it("refuses a complete PDF document", async () => {
    const body = await readFile(new URL("./test-fixtures/minimal.pdf", import.meta.url), "utf8");
    const engine = await createSqliteEngine();
    await expect(
      engine.materializeImport({
        name: "minimal.pdf",
        mediaType: "application/pdf",
        body,
        tableName: "rows",
      }),
    ).resolves.toMatchObject({ ok: false, code: "unsupported-import-source" });
  });

  it.each(["id,note\na,first,discarded", 'id,note\na,"unfinished'])(
    "refuses malformed CSV: %s",
    async (body) => {
      const engine = await createSqliteEngine();
      await expect(
        engine.materializeImport({
          name: "bad.csv",
          mediaType: "text/csv",
          body,
          tableName: "rows",
        }),
      ).resolves.toMatchObject({ ok: false });
    },
  );

  it.each(["csv", "json"])("preserves integer boundaries in mixed %s columns", async (format) => {
    const values = [
      "42",
      "9007199254740991",
      "9007199254740992",
      "9007199254740993",
      "-9007199254740991",
      "-9007199254740992",
      "-9007199254740993",
      "9223372036854775808",
      "1e999",
    ];
    const rows = values.map((value, index) => ({ id: String(index), value }));
    const body =
      format === "csv"
        ? "id,value\n" + rows.map((row) => `${row.id},${row.value}`).join("\n")
        : JSON.stringify(rows);
    const engine = await createSqliteEngine();
    const result = await engine.materializeImport({
      name: `data.${format}`,
      mediaType: format === "csv" ? "text/csv" : "application/json",
      body,
      tableName: "rows",
    });
    if (!result.ok) throw new Error(result.message);
    expect(await readTable(result.bytes, result.tableName)).toEqual(rows);
  });

  it("preserves sparse JSON columns and booleans alongside text", async () => {
    const engine = await createSqliteEngine();
    const result = await engine.materializeImport({
      name: "mixed.jsonl",
      mediaType: "application/x-ndjson",
      body: '{"constructor":"tea","value":true}\n{"value":"yes"}\n{"value":false}',
      tableName: "rows",
    });
    if (!result.ok) throw new Error(result.message);
    expect(await readTable(result.bytes, result.tableName)).toEqual([
      { id: "row_1", constructor: "tea", value: "true" },
      { id: "row_2", constructor: null, value: "yes" },
      { id: "row_3", constructor: null, value: "false" },
    ]);
  });

  it("splits tab-separated records and reserves later IDs before filling gaps", async () => {
    const engine = await createSqliteEngine();
    const result = await engine.materializeImport({
      name: "names.tsv",
      mediaType: "text/plain",
      body: 'id\tname\n\t"Lee, Jo"\nrow_1\tSam\nrow_1_2\tMax',
      tableName: "rows",
    });
    if (!result.ok) throw new Error(result.message);
    expect(await readTable(result.bytes, result.tableName)).toEqual([
      { id: "row_1", name: "Sam" },
      { id: "row_1_2", name: "Max" },
      { id: "row_1_3", name: "Lee, Jo" },
    ]);
  });

  it("refuses a CSV that repeats an id", async () => {
    const engine = await createSqliteEngine();
    await expect(
      engine.materializeImport({
        name: "duplicate.csv",
        mediaType: "text/csv",
        body: "id,value\na,1\na,2",
        tableName: "rows",
      }),
    ).resolves.toMatchObject({ ok: false, code: "sqlite-materialize-failed" });
  });
});
