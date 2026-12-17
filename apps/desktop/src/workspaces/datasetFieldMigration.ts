import { randomUUID } from "node:crypto";
import {
  datasetColumnFields,
  type DatasetColumnField,
  type DatasetDefinition,
} from "@dohc/security-contract/dataset";
import {
  hasGeneratedDatasetSchema,
  hasGeneratedDatasetSources,
} from "@dohc/app-backend-runtime/dataset-host";
import { generateDatasetSchema } from "./datasetGenerator";
export { hasGeneratedDatasetSources };

const quote = (name: string) => `"${name}"`;
const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
const temporary = () => `migration_${randomUUID().replaceAll("-", "")}`;
// Marks the sentence a field change's guard refuses with, wherever the runtime's failure carries it.
const FIELD_REFUSAL = "dohc-field-refusal: ";

/** A field change that records or a published form prevent. Show the reason in the dialog. */
export class FieldChangeRefusalError extends Error {
  override name = "FieldChangeRefusalError";
}
/** The refusal a field change's guard raised, if this failure is one. */
export function fieldChangeRefusal(error: unknown): FieldChangeRefusalError | null {
  const message = error instanceof Error ? error.message : "";
  const at = message.indexOf(FIELD_REFUSAL);
  return at < 0 ? null : new FieldChangeRefusalError(message.slice(at + FIELD_REFUSAL.length));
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
  if (!hasGeneratedDatasetSchema(input.schemaSql, input.previous))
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
