import { createHash, randomUUID } from "node:crypto";
import { constants, DatabaseSync } from "node:sqlite";
import {
  datasetColumnFields,
  type DatasetColumnField,
  type DatasetDefinition,
  type DatasetRevision,
} from "@dohc/security-contract/dataset";
import { hasGeneratedDatasetRevision } from "@dohc/security-contract/dataset-authorization";
import { generateDatasetSchema } from "./datasetGenerator";

const quote = (name: string) => `"${name}"`;
const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
const temporary = () => `migration_${randomUUID().replaceAll("-", "")}`;
// Marks the sentence a field change's guard refuses with, wherever the runtime's failure carries it.
const FIELD_REFUSAL = "dohc-field-refusal: ";

/** A field change that records stop. The message is the sentence to show where the change was asked. */
class FieldChangeRefusalError extends Error {
  override name = "FieldChangeRefusalError";
}
/** The refusal a field change's guard raised, if this failure is one. */
export function fieldChangeRefusal(error: unknown): FieldChangeRefusalError | null {
  const message = error instanceof Error ? error.message : "";
  const at = message.indexOf(FIELD_REFUSAL);
  return at < 0 ? null : new FieldChangeRefusalError(message.slice(at + FIELD_REFUSAL.length));
}

function tableConstraints(sql: string): string[] {
  const start = sql.indexOf("("),
    clauses: string[] = [];
  let part = "",
    depth = 0,
    quoted = "";
  for (let index = start + 1; index < sql.length; index++) {
    const char = sql[index]!;
    if (quoted) {
      part += char;
      if (char === quoted) {
        if (sql[index + 1] === quoted) part += sql[++index];
        else quoted = "";
      }
    } else if (char === "'" || char === '"') {
      quoted = char;
      part += char;
    } else if (char === "(") {
      depth++;
      part += char;
    } else if (char === ")" && depth > 0) {
      depth--;
      part += char;
    } else if ((char === "," || char === ")") && depth === 0) {
      clauses.push(part.trim());
      part = "";
      if (char === ")") {
        clauses.push(sql.slice(index + 1).trim());
        break;
      }
    } else part += char;
  }
  return clauses.sort();
}

/** Compare physical constraints, including earlier ALTER ADD output, before replacing a generated schema. */
function generatedSchema(actual: string, definition: DatasetDefinition): boolean {
  const inspect = (sql: string) => {
    const db = new DatabaseSync(":memory:", { allowExtension: false });
    try {
      // Inspection cannot run authored statements or access another database.
      db.setAuthorizer((action, first, second, database) => {
        if (database !== null && database !== "main") return constants.SQLITE_DENY;
        if (
          [
            constants.SQLITE_CREATE_TABLE,
            constants.SQLITE_CREATE_INDEX,
            constants.SQLITE_CREATE_TRIGGER,
            constants.SQLITE_REINDEX,
          ].includes(action)
        )
          return constants.SQLITE_OK;
        if (
          [constants.SQLITE_READ, constants.SQLITE_INSERT, constants.SQLITE_UPDATE].includes(
            action,
          ) &&
          ["sqlite_master", "sqlite_schema"].includes(first ?? "")
        )
          return constants.SQLITE_OK;
        if (
          action === constants.SQLITE_READ &&
          definition.tables.some((table) => table.sqlName === first)
        )
          return constants.SQLITE_OK;
        if (
          action === constants.SQLITE_FUNCTION &&
          ["json_valid", "json_type", "json_array_length", "json_extract", "typeof"].includes(
            second ?? "",
          )
        )
          return constants.SQLITE_OK;
        return constants.SQLITE_DENY;
      });
      db.exec(sql);
      db.setAuthorizer(null);
      // dohc adds a unique field as a plain column and a unique index, where the generator writes UNIQUE in the column. Both are one key.
      const keys: string[] = [];
      const objects = db
        .prepare(
          "SELECT type,name,sql FROM sqlite_schema WHERE type IN ('trigger','view','index') AND sql IS NOT NULL ORDER BY type,name",
        )
        .all()
        .filter((object) => {
          const key = /^CREATE UNIQUE INDEX "[^"]+" ON "([^"]+)" \("([^"]+)"\)$/.exec(
            String(object.sql),
          );
          if (key) keys.push(`${key[1]}.${key[2]}`);
          return !key;
        });
      const tables = definition.tables.map((table) => ({
        name: table.sqlName,
        constraints: tableConstraints(
          String(
            db
              .prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?")
              .get(table.sqlName)!.sql,
          ),
        )
          .map((clause) => {
            const key = /^("([^"]+)" (?:TEXT|REAL|INTEGER)(?: NOT NULL)?) UNIQUE(?= |$)/.exec(
              clause,
            );
            if (!key) return clause;
            keys.push(`${table.sqlName}.${key[2]}`);
            return key[1] + clause.slice(key[0].length);
          })
          .sort(),
      }));
      const tableNames = db
        .prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")
        .all();
      return JSON.stringify({ tables, objects, keys: keys.sort(), tableNames });
    } finally {
      db.close();
    }
  };
  // Exact source proves predicates, while structural inspection accepts only dohc's known ALTER ADD layout.
  if (actual === generateDatasetSchema(definition)) return true;
  try {
    return inspect(actual) === inspect(generateDatasetSchema(definition));
  } catch {
    return false;
  }
}

/**
 * dohc generated the revision's schema and operation code, so each operation does what its kind and fields declare.
 * `schemaSql` is the saved schema the revision names. Edited generated code counts as custom.
 */
export function hasGeneratedDatasetSources(revision: DatasetRevision, schemaSql: string): boolean {
  return (
    hasGeneratedDatasetRevision(revision) &&
    createHash("sha256").update(schemaSql).digest("hex") === revision.schemaSha256 &&
    generatedSchema(schemaSql, revision.definition)
  );
}

export function generateFieldMigration(input: {
  previous: DatasetDefinition;
  next: DatasetDefinition;
  schemaSql: string;
  tableId: string;
  field: DatasetColumnField;
  /** The marks text becomes a number by, written into the migration so it converts the same way everywhere. */
  numberMarks: { group: string; decimal: string };
}) {
  if (!generatedSchema(input.schemaSql, input.previous))
    throw new Error(
      "This field uses custom SQL constraints. Edit the schema source, then choose Review source change.",
    );
  const table = input.next.tables.find((table) => table.tableId === input.tableId)!;
  const next = datasetColumnFields(table).find((field) => field.fieldId === input.field.fieldId)!;
  const field = input.field,
    sql: string[] = [],
    name = quote(field.sqlColumn),
    tableName = quote(table.sqlName),
    toNumber = (column: string) =>
      `dohc_migration_number(${column}, ${literal(input.numberMarks.group)}, ${literal(input.numberMarks.decimal)})`;
  // Each refusal names how many records stop the change, and values a person finds in the table, never record IDs.
  const records = (one: string, many: string) =>
    `CASE count(*) WHEN 1 THEN '1 record ${one}' ELSE count(*) || ' records ${many}' END`;
  const refusals: string[] = [];
  if (field.type === "text" && next.type === "number") {
    const unconvertible = `${name} IS NOT NULL AND ${toNumber(name)} IS NULL`;
    refusals.push(
      `SELECT ${literal(`Cannot change ${field.name} to a number: `)} || ${records("holds", "hold")} || ' text that is not a number, such as ' || (SELECT group_concat(shown, ', ') FROM (SELECT DISTINCT '"' || substr(${name}, 1, 40) || '"' AS shown FROM ${tableName} WHERE ${unconvertible} LIMIT 3)) || ${literal(`. Change those values in ${field.name}, then review again.`)} FROM ${tableName} WHERE ${unconvertible} HAVING count(*) > 0`,
    );
  }
  if (next.required)
    refusals.push(
      `SELECT ${literal(`Cannot make ${field.name} required: `)} || ${records("has", "have")} || ${literal(` no ${field.name}. Fill them in, then review again.`)} FROM ${tableName} WHERE ${name} IS NULL HAVING count(*) > 0`,
    );
  if (refusals.length) {
    const guard = temporary();
    sql.push(
      `CREATE TABLE ${quote(guard)} (message TEXT);`,
      `CREATE TRIGGER ${quote(`${guard}_check`)} BEFORE INSERT ON ${quote(guard)} BEGIN SELECT RAISE(ABORT, ${literal(FIELD_REFUSAL)} || NEW.message); END;`,
      ...refusals.map((refusal) => `INSERT INTO ${quote(guard)} ${refusal};`),
      `DROP TABLE ${quote(guard)};`,
    );
  }
  const copies = input.previous.tables.map((table) => ({ table, copy: temporary() }));
  for (const { table, copy } of copies)
    sql.push(`CREATE TABLE ${quote(copy)} AS SELECT * FROM ${quote(table.sqlName)};`);
  for (const { table } of copies) sql.push(`DROP TABLE ${quote(table.sqlName)};`);
  const schemaSql = generateDatasetSchema(input.next);
  const triggerStart = schemaSql.indexOf("CREATE TRIGGER ");
  sql.push(triggerStart < 0 ? schemaSql : schemaSql.slice(0, triggerStart));
  for (const { table: old, copy } of copies) {
    const columns = [
      ...datasetColumnFields(old).map((field) => field.sqlColumn),
      "_record_version",
    ];
    const expressions = columns.map((column) =>
      old.tableId === table.tableId && column === field.sqlColumn && field.type !== next.type
        ? next.type === "number"
          ? toNumber(quote(column))
          : `dohc_migration_number_text(${quote(column)})`
        : quote(column),
    );
    sql.push(
      `INSERT INTO ${quote(old.sqlName)} (${columns.map(quote).join(",")}) SELECT ${expressions.join(",")} FROM ${quote(copy)};`,
      `DROP TABLE ${quote(copy)};`,
    );
  }
  if (triggerStart >= 0) sql.push(schemaSql.slice(triggerStart));
  return { schemaSql, migrationSql: sql.join("\n") };
}
