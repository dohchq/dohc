import {
  datasetColumnFields,
  type DatasetColumnField,
  type DatasetDefinition,
  type DatasetTable,
} from "./dataset";

const quote = (name: string) => `"${name}"`;
const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
const versionColumn = "_record_version";

function sqlDefault(field: DatasetColumnField): string {
  if (field.default === null) return "NULL";
  if (typeof field.default === "boolean") return field.default ? "1" : "0";
  if (typeof field.default === "number") return String(field.default);
  return literal(typeof field.default === "string" ? field.default : JSON.stringify(field.default));
}

// A many-link rule counts the places in a list as n in a table of its own. A linked table can have a column named n or
// be named positions, and SQL would then read that instead. No table can start with dohc_, so these names can't clash.
// Other Collections' rules keep their exact text.
const PLAIN = { positions: "positions", place: "n" };
const RESERVED = { positions: "dohc_p", place: "dohc_p.n" };
const clashes = (target: DatasetTable) =>
  target.sqlName.toLowerCase() === "positions" ||
  datasetColumnFields(target).some((field) => field.sqlColumn.toLowerCase() === "n");

export function generateDatasetSchema(definition: DatasetDefinition): string {
  return schema(definition, (target) => (clashes(target) ? RESERVED : PLAIN));
}

/** The schema dohc generated before it avoided a linked table's own names. Collections keep it until their next rebuild. */
export function earlierDatasetSchema(definition: DatasetDefinition): string {
  return schema(definition, () => PLAIN);
}

function schema(
  definition: DatasetDefinition,
  namesFor: (target: DatasetTable) => typeof PLAIN,
): string {
  const statements: string[] = [];
  for (const table of definition.tables) {
    const columns = datasetColumnFields(table).map((field) => {
      const column = quote(field.sqlColumn);
      const target =
        field.relation &&
        definition.tables.find((candidate) => candidate.tableId === field.relation!.tableId)!;
      const targetField =
        target &&
        datasetColumnFields(target).find(
          (candidate) => candidate.fieldId === field.relation!.fieldId,
        )!;
      const numeric =
        field.type === "number" ||
        (targetField && !field.relation!.many && targetField.type === "number");
      // ANY keeps a vector out of full-text search, which indexes TEXT columns, and marks it for vector search.
      const type =
        field.type === "checkbox"
          ? "INTEGER"
          : numeric
            ? "REAL"
            : field.type === "vector"
              ? "ANY"
              : "TEXT";
      let sql = `${column} ${type}${field.required ? " NOT NULL" : ""}${field.sqlColumn === table.primaryKey ? " PRIMARY KEY" : field.unique ? " UNIQUE" : ""}`;
      if (Object.hasOwn(field, "default")) sql += ` DEFAULT ${sqlDefault(field)}`;
      if (field.sqlColumn === table.primaryKey && numeric)
        sql += ` CHECK (${column} BETWEEN -9007199254740991 AND 9007199254740991 AND ${column}=CAST(${column} AS INTEGER))`;
      if (field.type === "checkbox") sql += ` CHECK (${column} IN (0,1))`;
      if (field.type === "select")
        sql += ` CHECK (${column} IN (${field.options!.map(literal).join(",")}))`;
      if (field.type === "multi-select" || field.relation?.many)
        sql += ` CHECK (${column} IS NULL OR (json_valid(${column}) AND json_type(${column})='array'))`;
      if (field.type === "vector")
        sql += ` CHECK (${column} IS NULL OR (typeof(${column})='text' AND json_valid(${column}) AND json_type(${column})='array' AND json_array_length(${column})=${field.dimensions}))`;
      if (target && !field.relation!.many)
        sql += ` REFERENCES ${quote(target.sqlName)}(${quote(targetField!.sqlColumn)}) ON UPDATE RESTRICT ON DELETE RESTRICT`;
      return sql;
    });
    columns.push(
      `${quote(versionColumn)} INTEGER NOT NULL DEFAULT 1 CHECK (${quote(versionColumn)} > 0)`,
    );
    statements.push(
      `CREATE TABLE ${quote(table.sqlName)} (\n  ${columns.join(",\n  ")}\n) STRICT;`,
    );
    for (const field of datasetColumnFields(table).filter(
      (field) =>
        field.sqlColumn !== table.primaryKey &&
        !field.unique &&
        !field.relation?.many &&
        !["attachment", "multi-select", "vector"].includes(field.type),
    )) {
      statements.push(
        `CREATE INDEX ${quote(`idx_${field.fieldId.replaceAll("-", "")}`)} ON ${quote(table.sqlName)} (${quote(field.sqlColumn)},${quote(table.primaryKey)});`,
      );
    }
  }
  // JSON relations retain the declared tables while SQL triggers protect authored operations too.
  for (const table of definition.tables)
    for (const field of datasetColumnFields(table).filter((field) => field.relation?.many)) {
      const target = definition.tables.find(
        (candidate) => candidate.tableId === field.relation!.tableId,
      )!;
      const targetField = datasetColumnFields(target).find(
        (candidate) => candidate.fieldId === field.relation!.fieldId,
      )!;
      const suffix = field.fieldId.replaceAll("-", "");
      const { positions, place } = namesFor(target);
      // json_each is a virtual table outside the approved table capability. Use scalar JSON functions instead.
      const indices = (column: string) =>
        `WITH RECURSIVE ${positions}(n) AS (SELECT 0 WHERE json_array_length(${column}) > 0 UNION ALL SELECT n+1 FROM ${positions} WHERE n+1 < json_array_length(${column}))`;
      const column = `NEW.${quote(field.sqlColumn)}`;
      const extracted = `json_extract(${column},'$[' || ${place} || ']')`;
      const types = targetField.type === "number" ? "'integer','real'" : "'text'";
      const missing = `EXISTS (${indices(column)} SELECT 1 FROM ${positions} WHERE json_type(${column},'$[' || n || ']') NOT IN (${types}) OR NOT EXISTS (SELECT 1 FROM ${quote(target.sqlName)} AS target WHERE target.${quote(targetField.sqlColumn)}=${extracted}))`;
      for (const event of ["INSERT", "UPDATE"])
        statements.push(
          `CREATE TRIGGER ${quote(`rel_${suffix}_${event.toLowerCase()}`)} BEFORE ${event} ON ${quote(table.sqlName)} WHEN ${missing} BEGIN SELECT RAISE(ABORT,'Unknown related record'); END;`,
        );
      const source = `source.${quote(field.sqlColumn)}`;
      const linked = `EXISTS (SELECT 1 FROM ${quote(table.sqlName)} AS source WHERE EXISTS (${indices(source)} SELECT 1 FROM ${positions} WHERE json_extract(${source},'$[' || n || ']')=OLD.${quote(targetField.sqlColumn)}))`;
      statements.push(
        `CREATE TRIGGER ${quote(`rel_${suffix}_delete`)} BEFORE DELETE ON ${quote(target.sqlName)} WHEN ${linked} BEGIN SELECT RAISE(ABORT,'Record is still linked'); END;`,
      );
      statements.push(
        `CREATE TRIGGER ${quote(`rel_${suffix}_target`)} BEFORE UPDATE OF ${quote(targetField.sqlColumn)} ON ${quote(target.sqlName)} WHEN NEW.${quote(targetField.sqlColumn)} IS NOT OLD.${quote(targetField.sqlColumn)} AND ${linked} BEGIN SELECT RAISE(ABORT,'Record is still linked'); END;`,
      );
    }
  return statements.join("\n\n") + "\n";
}
