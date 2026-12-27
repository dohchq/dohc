import { createRequire } from "node:module";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

type ColumnType = "INTEGER" | "REAL" | "TEXT";
type Row = Record<string, unknown>;

export type ImportDataInput = {
  name: string;
  mediaType: string;
  body: string;
  tableName: string;
};

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

// Named requireModule (not `require`): bundlers that emit an ESM chunk with a
// CommonJS shim inject their own top-level `const require`, and a second
// declaration is a SyntaxError at load time.
const requireModule = createRequire(import.meta.url);

function error(code: string, message: string) {
  return { ok: false as const, code, message };
}

function quoteIdent(name: string): string {
  if (!IDENT_RE.test(name)) throw new Error(`Invalid SQLite identifier: ${name}`);
  return `"${name}"`;
}

function bindValue(value: unknown, type: ColumnType): string | number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    // Node binds numbers as doubles; SQLite's TEXT conversion can round them.
    return type === "TEXT" ? String(value) : Number(value);
  }
  return JSON.stringify(value);
}

function createTable(db: DatabaseSync, tableName: string, rows: Row[]) {
  const names = new Set(["id"]);
  for (const row of rows) {
    for (const key of Object.keys(row)) names.add(key);
  }
  const columns = Array.from(names, (name) => ({
    name,
    sql: quoteIdent(name),
    type: inferColumnType(rows, name),
  }));
  const definitions = columns.map(
    ({ name, sql, type }) => `${sql} ${type}${name === "id" ? " PRIMARY KEY NOT NULL" : ""}`,
  );
  const table = quoteIdent(tableName);
  // Batch the inserts. On failure the caller closes and discards this scratch database.
  db.exec("BEGIN");
  db.exec(`CREATE TABLE ${table} (${definitions.join(", ")})`);
  const statement = db.prepare(
    `INSERT INTO ${table} (${columns.map(({ sql }) => sql).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
  );
  for (const row of rows) {
    statement.run(...columns.map(({ name, type }) => bindValue(row[name], type)));
  }
  db.exec("COMMIT");
}

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function materializeTable(Database: typeof DatabaseSync, tableName: string, rows: Row[]) {
  return await withTempDir("dohc-sqlite-materialize-", async (dir) => {
    const file = join(dir, "database.sqlite");
    const db = new Database(file);
    try {
      // This scratch database becomes bytes immediately; it does not need crash recovery.
      db.exec("PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF");
      createTable(db, tableName, rows);
      db.close();
      const bytes = await readFile(file);
      return {
        ok: true as const,
        bytes,
      };
    } catch (cause) {
      try {
        db.close();
      } catch {}
      return error(
        "sqlite-materialize-failed",
        cause instanceof Error ? cause.message : "Could not materialize SQLite database.",
      );
    }
  });
}

function inferColumnType(rows: Row[], column: string): ColumnType {
  let type: ColumnType = "INTEGER";
  let present = false;
  for (const row of rows) {
    const value = row[column];
    if (value === null || value === undefined) continue;
    present = true;
    if (typeof value === "number") {
      if (!Number.isInteger(value)) type = "REAL";
    } else if (typeof value !== "boolean") return "TEXT";
  }
  return present ? type : "TEXT";
}

function safeIdentifier(raw: string, fallback: string): string {
  const normalized = raw
    .trim()
    .replace(/^[`"']+|[`"']+$/g, "")
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const candidate = normalized || fallback;
  return /^[A-Za-z_]/.test(candidate) ? candidate : `_${candidate}`;
}

function uniqueIdentifiers(values: string[]): string[] {
  const bases = values.map((value, index) => safeIdentifier(value, `column_${index + 1}`));
  const reserved = new Set(["id", ...bases.map((base) => base.toLowerCase())]);
  const used = new Set<string>();
  const suffixes = new Map<string, number>();
  return bases.map((base) => {
    const key = base.toLowerCase();
    let name = base;
    if (used.has(key) || (key === "id" && base !== "id")) {
      let suffix = suffixes.get(key) ?? 2;
      do {
        name = `${base}_${suffix++}`;
      } while (reserved.has(name.toLowerCase()) || used.has(name.toLowerCase()));
      suffixes.set(key, suffix);
    }
    used.add(name.toLowerCase());
    return name;
  });
}

const NUMERIC_TEXT = /^-?(?:\d+|\d+\.\d+|\d+e[+-]?\d+|\d+\.\d+e[+-]?\d+)$/i;

function unsafeNumericText(value: unknown): boolean {
  if (typeof value !== "string" || !NUMERIC_TEXT.test(value)) return false;
  const number = Number(value);
  return !Number.isFinite(number) || (Number.isInteger(number) && !Number.isSafeInteger(number));
}

function parseScalar(value: unknown, columnName?: string): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (columnName === "id") return value;
  if (trimmed === "") return null;
  if (/^(true|false)$/i.test(trimmed)) return /^true$/i.test(trimmed);
  if (NUMERIC_TEXT.test(trimmed) && !/^-?0\d/.test(trimmed) && !unsafeNumericText(trimmed))
    return Number(trimmed);
  return value;
}

function parseDelimitedRecords(body: string, delimiter: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let inQuotes = false;
  let quoteClosed = false;

  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    const next = body[index + 1];
    if (char === '"') {
      if (inQuotes && next === '"') {
        field += '"';
        index += 1;
      } else {
        if (!inQuotes && (field !== "" || quoteClosed))
          throw new Error("CSV quotes must surround the whole field.");
        if (inQuotes) quoteClosed = true;
        inQuotes = !inQuotes;
      }
    } else if (char === delimiter && !inQuotes) {
      record.push(field);
      field = "";
      quoteClosed = false;
    } else if ((char === "\n" || char === "\r") && !inQuotes) {
      if (char === "\r" && next === "\n") index += 1;
      record.push(field);
      records.push(record);
      record = [];
      field = "";
      quoteClosed = false;
    } else {
      if (quoteClosed) throw new Error("CSV field contains text after its closing quote.");
      field += char;
    }
  }
  if (inQuotes) throw new Error("CSV field has an unfinished quote.");
  record.push(field);
  records.push(record);

  return records.filter(
    (row, index) => index < records.length - 1 || row.some((cell) => cell.trim() !== ""),
  );
}

function rowsFromDelimitedRecords(records: string[][]): Row[] {
  if (records.length < 1) return [];
  const headers = uniqueIdentifiers(records[0].map((cell) => cell.trim()));
  if (records.slice(1).some((row) => row.length > headers.length)) {
    throw new Error("Import row contains more cells than its header.");
  }
  const dataRecords = records.slice(1).filter((row) => row.some((cell) => cell.trim() !== ""));
  const rows = dataRecords.map((row) => {
    const out: Row = Object.create(null);
    for (let index = 0; index < headers.length; index += 1) {
      const column = headers[index];
      out[column] = parseScalar(row[index] ?? "", column);
    }
    return out;
  });
  headers.forEach((column, columnIndex) => {
    if (column === "id") return;
    const kinds = new Set<string>();
    for (const row of rows) {
      const value = row[column];
      if (value !== null && value !== undefined) kinds.add(typeof value);
    }
    if (kinds.size === 1 && !kinds.has("string")) return;
    rows.forEach((row, rowIndex) => {
      const cell = dataRecords[rowIndex][columnIndex];
      if (cell !== undefined && cell !== "") row[column] = cell;
    });
  });
  return rows;
}

function assignRowIds(rows: Row[]) {
  // Reserve all explicit IDs first, including ones later in the file. Duplicate
  // explicit IDs still fail the primary-key constraint.
  const supplied = new Set<string>();
  for (const row of rows) {
    const id = String(row.id ?? "");
    row.id = id.trim() ? id : null;
    if (row.id !== null) supplied.add(id);
  }
  rows.forEach((row, index) => {
    if (row.id !== null) return;
    const base = `row_${index + 1}`;
    let id = base;
    for (let suffix = 2; supplied.has(id); suffix++) id = `${base}_${suffix}`;
    row.id = id;
  });
}

function parseJsonArray(body: string): Row[] | null {
  try {
    const value = parseImportJson(body);
    if (!Array.isArray(value)) return null;
    return normalizeImportedRows(value);
  } catch {
    return null;
  }
}

function parseJsonl(body: string): Row[] | null {
  try {
    return normalizeImportedRows(
      body
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => parseImportJson(line)),
    );
  } catch {
    return null;
  }
}

function parseImportJson(body: string): unknown {
  // The reviver's source token survives precision lost before the callback runs.
  return JSON.parse(body, (_key: string, value: unknown, context?: { source?: string }) =>
    typeof value === "number" && context?.source && unsafeNumericText(context.source)
      ? context.source
      : value,
  );
}

function splitMarkdownRow(line: string): string[] {
  const text = line.trim();
  const cells: string[] = [];
  let cell = "";
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === "\\" && (text[index + 1] === "|" || text[index + 1] === "\\")) {
      cell += text[++index];
    } else if (char === "|") {
      cells.push(cell.trim());
      cell = "";
    } else cell += char;
  }
  cells.push(cell.trim());
  if (text.startsWith("|")) cells.shift();
  if (cells[cells.length - 1] === "" && cell === "") cells.pop();
  return cells;
}

function isMarkdownSeparator(cells: string[]) {
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell.trim()));
}

function parseMarkdownTable(body: string): Row[] | null {
  const lines = body.split(/\r?\n/).map((line) => line.trim());
  for (let index = 0; index < lines.length - 1; index += 1) {
    const headers = splitMarkdownRow(lines[index]);
    const separator = splitMarkdownRow(lines[index + 1]);
    if (
      !lines[index].includes("|") ||
      headers.length !== separator.length ||
      !isMarkdownSeparator(separator)
    )
      continue;
    const records: string[][] = [headers];
    for (const line of lines.slice(index + 2)) {
      if (!line.includes("|") || line === "") break;
      const cells = splitMarkdownRow(line);
      records.push(cells);
    }
    return rowsFromDelimitedRecords(records);
  }
  return null;
}

function normalizeImportedRows(values: unknown[]): Row[] {
  const sources = values.map((value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : { value },
  );
  const keys = [...new Set(sources.flatMap((source) => Object.keys(source)))];
  const names = uniqueIdentifiers(keys);
  const columns = new Map(keys.map((key, index) => [key, names[index]]));
  return sources.map((source) => {
    const row: Row = Object.create(null);
    Object.entries(source).forEach(([key, item]) => {
      const column = columns.get(key)!;
      row[column] = item;
    });
    return row;
  });
}

function rowsForImport(input: ImportDataInput) {
  const mediaType = input.mediaType.split(";", 1)[0].trim().toLowerCase();
  const name = input.name.toLowerCase();
  const body = input.body.charCodeAt(0) === 0xfeff ? input.body.slice(1) : input.body;
  if (mediaType === "application/pdf" || name.endsWith(".pdf")) return null;
  if (mediaType.includes("jsonl") || mediaType.includes("ndjson") || name.endsWith(".jsonl")) {
    return parseJsonl(body);
  }
  if (mediaType.includes("json") || name.endsWith(".json")) {
    return parseJsonArray(body);
  }
  if (mediaType.includes("markdown") || name.endsWith(".md") || name.endsWith(".markdown")) {
    return parseMarkdownTable(body);
  }
  if (mediaType === "text/tab-separated-values" || name.endsWith(".tsv") || name.endsWith(".tab")) {
    return rowsFromDelimitedRecords(parseDelimitedRecords(body, "\t"));
  }
  if (mediaType.includes("csv") || name.endsWith(".csv") || mediaType.startsWith("text/")) {
    return rowsFromDelimitedRecords(parseDelimitedRecords(body, ","));
  }
  return null;
}

export async function createSqliteEngine() {
  const { DatabaseSync } = requireModule("node:sqlite") as typeof import("node:sqlite");

  async function materializeImport(input: ImportDataInput) {
    let rows: Row[] | null;
    try {
      rows = rowsForImport(input);
      if (rows) assignRowIds(rows);
    } catch (cause) {
      return error(
        "invalid-import-source",
        cause instanceof Error ? cause.message : "Import source is invalid.",
      );
    }
    if (!rows) {
      return error("unsupported-import-source", "Could not parse this import source.");
    }
    if (rows.length === 0) {
      return error("empty-import-source", "Import source did not contain any rows.");
    }
    const tableName = safeIdentifier(input.tableName, "rows");
    const materialized = await materializeTable(DatabaseSync, tableName, rows);
    if (!materialized.ok) return materialized;
    return {
      ok: true as const,
      tableName,
      rowCount: rows.length,
      bytes: materialized.bytes,
    };
  }

  return { materializeImport };
}
