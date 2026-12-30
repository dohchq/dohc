import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { constants, DatabaseSync } from "node:sqlite";
import {
  datasetColumnFields,
  datasetRevisionsPreserveAccess,
  parseDatasetRevision,
  type DatasetDefinition,
  type DatasetRevision,
  type DatasetTable,
} from "@dohc/security-contract/dataset";
import { hasGeneratedDatasetRevision } from "@dohc/security-contract/dataset-authorization";
import { verifyDatasetArtifacts } from "@dohc/security-contract/dataset-artifacts";
import { generateDatasetOperations } from "@dohc/security-contract/dataset-operations";
import {
  earlierDatasetSchema,
  generateDatasetSchema,
} from "@dohc/security-contract/dataset-schema";
import type { DatasetHead } from "./journal.js";
import { changesetColumns } from "./dataset-change-facts.js";
import { quote } from "./persistent-protocol.js";

/** Approval hashes the original rules. The journal stores their compiled executable. */
export function matchesGeneratedCollection(head: DatasetHead): boolean {
  try {
    const revision = parseDatasetRevision(JSON.parse(head.definitionJson));
    const { definition } = revision;
    if (
      revision.revisionSha256 !== head.cursor.approvedRevisionHash ||
      revision.datasetId !== head.cursor.datasetId ||
      definition.operations.some((op) => op.kind === "action") ||
      generateDatasetSchema(definition) !== head.schemaSql
    )
      return false;
    verifyDatasetArtifacts({
      revision,
      schemaSql: head.schemaSql,
      operationSource: generateDatasetOperations(definition),
    });
    return true;
  } catch {
    return false;
  }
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

const GENERATED_SCHEMA_CACHE_LIMIT = 256;
const generatedSchemaCache = new Map<string, boolean>();

/** Compare physical constraints, including earlier ALTER ADD output, before accepting a generated schema. */
export function hasGeneratedDatasetSchema(actual: string, definition: DatasetDefinition): boolean {
  return (
    matchesSchema(actual, generateDatasetSchema(definition), definition) ||
    matchesSchema(actual, earlierDatasetSchema(definition), definition)
  );
}

function inspectSchema<T>(
  sql: string,
  definition: DatasetDefinition,
  read: (db: DatabaseSync) => T,
  skipSeeds = false,
) {
  const db = new DatabaseSync(":memory:", { allowExtension: false });
  try {
    // Inspection cannot run authored statements or access another database.
    db.setAuthorizer((action, first, second, database) => {
      if (database !== null && database !== "main") return constants.SQLITE_DENY;
      // A shipped schema can seed its tables. Never execute its inserts while inspecting keys.
      // SQLite also reports a SELECT for a multi-row VALUES list.
      if (skipSeeds && action === constants.SQLITE_SELECT) return constants.SQLITE_IGNORE;
      if (
        skipSeeds &&
        action === constants.SQLITE_INSERT &&
        definition.tables.some((table) => table.sqlName === first)
      )
        return constants.SQLITE_IGNORE;
      if (
        skipSeeds &&
        action === constants.SQLITE_FUNCTION &&
        (second === "length" || second === "trim")
      )
        return constants.SQLITE_OK;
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
    return read(db);
  } finally {
    db.close();
  }
}

/** The changeset uses physical column order, including after an ALTER ADD. */
function historyTable(table: DatasetTable, names: string[]) {
  const { primaryKey, version, fields } = changesetColumns(table, names);
  return {
    tableId: table.tableId,
    width: names.length,
    key: primaryKey,
    numericKey: fields.find(({ column }) => column === primaryKey)?.field.type === "number",
    version,
    fields: new Map(fields.map((entry) => [entry.field.fieldId, entry])),
  };
}
export type HistoryTable = ReturnType<typeof historyTable>;

/** Prove both the primary index's comparison and the one a WHERE on its column inherits. */
function historyKey(db: DatabaseSync, table: DatasetTable, generated: boolean) {
  const name = quote(table.sqlName);
  const columns = db.prepare(`PRAGMA table_info(${name})`).all();
  const primary = columns.filter((column) => column.pk);
  if (primary.length !== 1 || primary[0]!.name !== table.primaryKey) return;
  const type = String(primary[0]!.type).toUpperCase();
  const layout = historyTable(
    table,
    columns.map((column) => String(column.name)),
  );
  // Generated REAL keys have a CHECK that restricts them to safe integers.
  if (layout.numericKey) {
    if (type !== "INTEGER" && !(generated && type === "REAL")) return;
  } else if (type !== "TEXT") return;
  const key = db
    .prepare(`PRAGMA index_list(${name})`)
    .all()
    .find((index) => index.origin === "pk");
  if (!key && type !== "INTEGER") return;
  const binary = (index: string) => {
    const fields = db
      .prepare(`PRAGMA index_xinfo(${quote(index)})`)
      .all()
      .filter((row) => row.key === 1);
    return (
      fields.length === 1 && fields[0]!.name === table.primaryKey && fields[0]!.coll === "BINARY"
    );
  };
  if (key && !binary(String(key.name))) return;
  db.exec(`CREATE INDEX dohc_history_key ON ${name}(${quote(table.primaryKey)})`);
  const exact = binary("dohc_history_key");
  db.exec("DROP INDEX dohc_history_key");
  if (!exact) return;
  return layout;
}

/** Inspect the approved schema once, irrespective of the number of events on the page. */
export function historyEditTables(
  schemaSql: string,
  definition: DatasetDefinition,
  generated: boolean,
) {
  const tables = new Map<string, HistoryTable>();
  if (generated && schemaSql === generateDatasetSchema(definition)) {
    for (const table of definition.tables) {
      const names = datasetColumnFields(table).map((field) => field.sqlColumn);
      tables.set(table.sqlName, historyTable(table, [...names, "_record_version"]));
    }
    return tables;
  }
  try {
    return inspectSchema(
      schemaSql,
      definition,
      (db) => {
        for (const table of definition.tables) {
          const verified = historyKey(db, table, generated);
          if (verified) tables.set(table.sqlName, verified);
        }
        return tables;
      },
      true,
    );
  } catch {
    // Unsupported schema statements leave the receipt available for display.
    return undefined;
  }
}

function matchesSchema(actual: string, expected: string, definition: DatasetDefinition): boolean {
  // Exact source proves predicates, while structural inspection accepts only dohc's known ALTER ADD layout.
  if (actual === expected) return true;
  const cacheKey = createHash("sha256").update(expected).update("\0").update(actual).digest("hex");
  const cached = generatedSchemaCache.get(cacheKey);
  if (cached !== undefined) {
    generatedSchemaCache.delete(cacheKey);
    generatedSchemaCache.set(cacheKey, cached);
    return cached;
  }
  const inspect = (sql: string) =>
    inspectSchema(sql, definition, (db) => {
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
    });
  let match = false;
  try {
    match = inspect(actual) === inspect(expected);
  } catch {
    match = false;
  }
  generatedSchemaCache.set(cacheKey, match);
  if (generatedSchemaCache.size > GENERATED_SCHEMA_CACHE_LIMIT) {
    const oldest = generatedSchemaCache.keys().next().value;
    if (oldest !== undefined) generatedSchemaCache.delete(oldest);
  }
  return match;
}

/**
 * dohc generated the revision's schema and operation code, so each operation does what its kind and fields declare.
 * `schemaSql` is the saved schema the revision names. Edited generated code counts as custom.
 */
export function hasGeneratedDatasetSources(
  revision: DatasetRevision,
  schemaSql: string,
  operationSource?: string,
): boolean {
  if (
    operationSource !== undefined &&
    createHash("sha256").update(operationSource).digest("hex") !== revision.operationsSha256
  )
    return false;
  return (
    hasGeneratedDatasetRevision(revision) &&
    createHash("sha256").update(schemaSql).digest("hex") === revision.schemaSha256 &&
    hasGeneratedDatasetSchema(schemaSql, revision.definition)
  );
}

export interface DatasetRevisionWithSources {
  readonly revision: DatasetRevision;
  readonly schemaSql?: string;
  readonly operationSource?: string;
}

/** Only the owner operations may regain a column. Compare the complete
 * definitions after taking that single column out of the saved one. */
export function removedOwnerField(
  saved: DatasetRevisionWithSources,
  current: DatasetRevisionWithSources,
) {
  const previous = structuredClone(saved.revision.definition);
  const next = current.revision.definition;
  const table = previous.tables[0],
    smaller = next.tables[0];
  if (
    !table ||
    !smaller ||
    previous.tables.length !== 1 ||
    saved.revision.revision + 1 !== current.revision.revision ||
    ![saved, current].every(
      ({ revision, schemaSql, operationSource }) =>
        schemaSql &&
        operationSource &&
        hasGeneratedDatasetSources(revision, schemaSql, operationSource),
    ) ||
    !datasetRevisionsPreserveAccess(current.revision, saved.revision, { generatedSources: true }) ||
    table.fields.some((f) => ["button", "relation", "attachment", "vector"].includes(f.type)) ||
    previous.operations.some((op) => op.rowFilter || op.rowStamp || op.kind === "action")
  )
    return;
  const key = table.fields.find((f) => f.type !== "button" && f.sqlColumn === table.primaryKey);
  if (
    key?.type !== "text" ||
    key.generated !== "record-id" ||
    previous.operations.some((op) => op.kind === "create" && op.fieldIds.includes(key.fieldId))
  )
    return;
  const field = table.fields.find(
    (f) => !smaller.fields.some((other) => other.fieldId === f.fieldId),
  );
  if (
    !field ||
    field.type === "button" ||
    field.required ||
    field.unique ||
    Object.hasOwn(field, "default") ||
    field.generated ||
    field.relation
  )
    return;
  const affected = previous.operations.filter((op) => op.fieldIds.includes(field.fieldId));
  if (
    affected.some((op) => op.access !== "owner") ||
    !isDeepStrictEqual(affected.map((op) => op.kind).sort(), ["create", "edit", "read"])
  )
    return;
  for (const op of affected) op.fieldIds = op.fieldIds.filter((id) => id !== field.fieldId);
  table.fields.splice(table.fields.indexOf(field), 1);
  previous.schemaPath = next.schemaPath;
  previous.operationsPath = next.operationsPath;
  if (isDeepStrictEqual(previous, next)) return { fieldId: field.fieldId, column: field.sqlColumn };
}

/** Host-verified compatibility check using stored schema and operation sources. */
export function datasetRevisionsCompatibleWithSources(
  previous: DatasetRevisionWithSources,
  current: DatasetRevisionWithSources,
): boolean {
  if (
    previous.revision.schemaSha256 === current.revision.schemaSha256 &&
    previous.revision.operationsSha256 === current.revision.operationsSha256
  )
    return datasetRevisionsPreserveAccess(previous.revision, current.revision);
  if (previous.schemaSql === undefined || current.schemaSql === undefined) return false;
  const generatedSources =
    hasGeneratedDatasetSources(previous.revision, previous.schemaSql, previous.operationSource) &&
    hasGeneratedDatasetSources(current.revision, current.schemaSql, current.operationSource);
  return datasetRevisionsPreserveAccess(previous.revision, current.revision, { generatedSources });
}
