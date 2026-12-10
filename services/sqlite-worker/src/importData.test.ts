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
  it.each([
    { name: "mixed-kinds.csv", mediaType: "text/csv", body: "id,qty\na,5\nb,TRUE" },
    {
      name: "mixed-kinds.md",
      mediaType: "text/markdown",
      body: "| id | qty |\n| --- | --- |\n| a | 5 |\n| b | TRUE |",
    },
  ])("preserves mixed boolean and numeric lexemes from $name", async (source) => {
    const engine = await createSqliteEngine();
    const result = await engine.materializeImport({ ...source, tableName: "rows" });
    if (!result.ok) throw new Error(result.message);
    expect(await readTable(result.bytes, result.tableName)).toEqual([
      { id: "a", qty: "5" },
      { id: "b", qty: "TRUE" },
    ]);
  });

  it.each(["json", "jsonl"])("imports a leading BOM once before %s parsing", async (format) => {
    const row = { id: "a", zip: "02134", note: "inside\uFEFFtext" };
    const engine = await createSqliteEngine();
    const result = await engine.materializeImport({
      name: `bom.${format}`,
      mediaType: "application/json",
      tableName: "rows",
      body: "\uFEFF" + JSON.stringify(format === "json" ? [row] : row),
    });
    if (!result.ok) throw new Error(result.message);
    expect(await readTable(result.bytes, result.tableName)).toEqual([row]);
  });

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

  it.each([
    "id,note\na,first,discarded",
    'id,note\na,"unfinished',
    'id,note\na,un"quoted',
    'id,note\na,"finished"extra',
  ])("refuses malformed CSV: %s", async (body) => {
    const engine = await createSqliteEngine();
    await expect(
      engine.materializeImport({ name: "bad.csv", mediaType: "text/csv", body, tableName: "rows" }),
    ).resolves.toMatchObject({ ok: false });
  });

  it("imports only the first contiguous Markdown table and preserves escaped pipes", async () => {
    const engine = await createSqliteEngine();
    const result = await engine.materializeImport({
      name: "data.md",
      mediaType: "text/markdown",
      tableName: "rows",
      body: "Prose | with a pipe\n\n| id | note |\n| --- | --- |\n| a | one\\|two |\n\nUnrelated | prose\n\n| id | other |\n| --- | --- |\n| b | discarded |",
    });
    if (!result.ok) throw new Error(result.message);
    expect(await readTable(result.bytes, result.tableName)).toEqual([{ id: "a", note: "one|two" }]);
  });

  it.each(["csv", "json", "jsonl"])(
    "preserves integer boundaries in mixed %s columns",
    async (format) => {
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
          : format === "json"
            ? JSON.stringify(rows)
            : rows.map((row) => JSON.stringify(row)).join("\n");
      const engine = await createSqliteEngine();
      const result = await engine.materializeImport({
        name: `data.${format}`,
        mediaType: format === "csv" ? "text/csv" : "application/json",
        body,
        tableName: "rows",
      });
      if (!result.ok) throw new Error(result.message);
      expect(await readTable(result.bytes, result.tableName)).toEqual(rows);
    },
  );

  it.each([
    { name: "empty.csv", mediaType: "text/csv", body: "id,value", code: "empty-import-source" },
    {
      name: "unsupported.bin",
      mediaType: "application/octet-stream",
      body: "data",
      code: "unsupported-import-source",
    },
    {
      name: "duplicate.csv",
      mediaType: "text/csv",
      body: "id,value\na,1\na,2",
      code: "sqlite-materialize-failed",
    },
  ])("refuses $name", async ({ code, ...source }) => {
    const engine = await createSqliteEngine();
    await expect(engine.materializeImport({ ...source, tableName: "rows" })).resolves.toMatchObject(
      { ok: false, code },
    );
  });
});
