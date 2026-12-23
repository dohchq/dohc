import { isUtf8 } from "node:buffer";
import { closeSync, openSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { sqliteFilePath } from "./sqlite-path.js";
import { DatabaseSync, constants, type SQLInputValue, type SQLOutputValue } from "node:sqlite";
import { databaseBytes, HEARTBEAT_ROWS, reject, unbudgeted } from "./persistent-protocol.js";
import type { CpuBudgets } from "./persistent-protocol.js";

const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;
type Columns = ReturnType<ReturnType<DatabaseSync["prepare"]>["all"]>;

function stageTable(
  source: DatabaseSync,
  shadow: DatabaseSync,
  table: string,
  heartbeat: () => void,
): string[] {
  const columns = source
    .prepare(`PRAGMA table_xinfo(${quote(table)})`)
    .all()
    .filter((column) => Number(column.hidden) === 0);
  const primary = columns
    .filter((column) => Number(column.pk) > 0)
    .sort((a, b) => Number(a.pk) - Number(b.pk));
  const index = source
    .prepare(`PRAGMA index_list(${quote(table)})`)
    .all()
    .find((index) => index.origin === "pk");
  const keys: Columns = index
    ? source
        .prepare(`PRAGMA index_xinfo(${quote(String(index.name))})`)
        .all()
        .filter((key) => key.key === 1)
    : [];
  const tableOptions = source
    .prepare("SELECT wr,strict FROM pragma_table_list WHERE schema='main' AND name=?")
    .get(table);
  const withoutRowid = tableOptions?.wr === 1,
    strict = tableOptions?.strict === 1;
  const alias =
    !index && primary.length === 1 && String(primary[0].type).toUpperCase() === "INTEGER";
  const nonAliasInteger =
    !withoutRowid &&
    !!index &&
    primary.length === 1 &&
    String(primary[0].type).toUpperCase() === "INTEGER";
  const definitions = columns.map((column) => {
    const key = keys.find((key) => key.name === column.name);
    return (
      `${quote(String(column.name))} ${column.type ? quote(String(column.type)) : ""}${key ? ` COLLATE ${quote(String(key.coll))}` : ""}` +
      (Number(column.pk) > 0 && alias
        ? " PRIMARY KEY"
        : Number(column.pk) > 0 && nonAliasInteger
          ? " PRIMARY KEY DESC NOT NULL"
          : Number(column.pk) > 0
            ? " NOT NULL"
            : "")
    );
  });
  if (!alias && !nonAliasInteger)
    definitions.push(
      `PRIMARY KEY (${primary
        .map((column) => {
          const key = keys.find((key) => key.name === column.name);
          return `${quote(String(column.name))}${key ? ` COLLATE ${quote(String(key.coll))}${key.desc === 1 ? " DESC" : ""}` : ""}`;
        })
        .join(",")})`,
    );
  const suffix = [withoutRowid ? "WITHOUT ROWID" : "", strict ? "STRICT" : ""]
    .filter(Boolean)
    .join(", ");
  shadow.exec(
    `CREATE TABLE ${quote(table)} (${definitions.join(",")})${suffix ? " " + suffix : ""}`,
  );
  const names = columns.map((column) => String(column.name));
  copyRows(source, shadow, table, names, heartbeat);
  return names;
}

// SQLite returns up to 2,000 values, and an exact copy reads two for each column.
const MAX_EXACT_COLUMNS = 1000;

function copyRows(
  source: DatabaseSync,
  target: DatabaseSync,
  table: string,
  columns: string[],
  heartbeat: () => void,
): void {
  const names = columns.map(quote);
  const select = source.prepare(`SELECT ${names.join(",")} FROM ${quote(table)} LIMIT -1 OFFSET ?`);
  select.setReadBigInts(true);
  const insert = target.prepare(
    `INSERT INTO ${quote(table)} (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`,
  );
  let rows = 0;
  // Returns false at the first record whose text JavaScript might have changed, if asked to check.
  const copy = (checkText: boolean): boolean => {
    for (const row of select.iterate(rows)) {
      const values = columns.map((column) => row[column]!);
      // JavaScript reads bytes that are not UTF-8 as this character.
      if (
        checkText &&
        values.some((value) => typeof value === "string" && value.includes("\uFFFD"))
      )
        return false;
      insert.run(...values);
      if (++rows % HEARTBEAT_ROWS === 0) heartbeat();
    }
    return true;
  };
  const canCopyExactly =
    names.length <= MAX_EXACT_COLUMNS &&
    [source, target].every((db) => db.prepare("PRAGMA encoding").get()!.encoding === "UTF-8");
  if (copy(canCopyExactly)) return;
  // An exact copy takes more memory, so a table whose text is all valid continues as before. Checking after
  // `copy` returns keeps its last record out of memory.
  if (hasInvalidText(source, table, names, heartbeat))
    copyExactRows(source, target, table, names, heartbeat);
  else copy(false);
}

function hasInvalidText(
  source: DatabaseSync,
  table: string,
  names: string[],
  heartbeat: () => void,
): boolean {
  const select = source.prepare(
    `SELECT ${names
      .map((name) => `CASE typeof(${name}) WHEN 'text' THEN CAST(${name} AS BLOB) END`)
      .join(",")} FROM ${quote(table)}`,
  );
  select.setReturnArrays(true);
  let rows = 0;
  for (const row of select.iterate()) {
    const texts = row as unknown as (Uint8Array | null)[];
    if (texts.some((bytes) => bytes && !isUtf8(bytes))) return true;
    if (++rows % HEARTBEAT_ROWS === 0) heartbeat();
  }
  return false;
}

/** Copies a table again from its first record, with text that is not UTF-8 as bytes. */
function copyExactRows(
  source: DatabaseSync,
  target: DatabaseSync,
  table: string,
  names: string[],
  heartbeat: () => void,
): void {
  target.exec(`DELETE FROM ${quote(table)}`);
  const select = source.prepare(
    `SELECT ${names
      .map(
        (name) =>
          `typeof(${name})='text',CASE typeof(${name}) WHEN 'text' THEN CAST(${name} AS BLOB) ELSE ${name} END`,
      )
      .join(",")} FROM ${quote(table)}`,
  );
  select.setReadBigInts(true);
  select.setReturnArrays(true);
  const insert = target.prepare(
    `INSERT INTO ${quote(table)} (${names.join(",")}) VALUES (${names
      .map(() => "CASE ? WHEN 1 THEN CAST(? AS TEXT) ELSE ? END")
      .join(",")})`,
  );
  let rows = 0;
  for (const row of select.iterate()) {
    const read = row as unknown as SQLOutputValue[];
    insert.run(
      ...names.flatMap((_, index): SQLInputValue[] => {
        const value = read[index * 2 + 1]!;
        if (read[index * 2] !== 1n) return [0, null, value];
        const bytes = value as Uint8Array;
        return isUtf8(bytes)
          ? [0, null, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString()]
          : [1, bytes, null];
      }),
    );
    if (++rows % HEARTBEAT_ROWS === 0) heartbeat();
  }
}

/** Called only after the fast replay transaction rolls back a secondary-constraint conflict. */
// `steps` reports each phase to the host. Copying and rebuilding every row runs
// the app's indexes and generated columns, so each runs as a dataset check.
export function replayThroughShadow(
  database: DatabaseSync,
  input: {
    directory: string;
    tables: string[];
    changeset: Uint8Array;
    databaseBytes: number;
    checkForeignKeys?: boolean;
  },
  commit: () => void,
  steps: { progress(step: string): void; datasetCheck: CpuBudgets["datasetCheck"] } = {
    progress() {},
    datasetCheck: unbudgeted.datasetCheck,
  },
): void {
  const path = join(input.directory, "replay.sqlite");
  closeSync(openSync(path, "wx", 0o600));
  let shadow: DatabaseSync | undefined;
  // The replayed dataset holds at most the current rows and the changeset's.
  const bytes = databaseBytes(database) + input.changeset.byteLength;
  const staging = "copying the dataset for the replay",
    rebuilding = "rebuilding the dataset from the replay copy";
  try {
    steps.progress(staging);
    shadow = new DatabaseSync(sqliteFilePath(path), {
      allowExtension: false,
      enableForeignKeyConstraints: false,
      enableDoubleQuotedStringLiterals: false,
    });
    shadow.exec(
      `PRAGMA trusted_schema=OFF; PRAGMA journal_mode=DELETE; PRAGMA temp_store=MEMORY; PRAGMA max_page_count=${Math.floor(input.databaseBytes / 4096)}; BEGIN IMMEDIATE;`,
    );
    const tables = steps.datasetCheck(bytes, () => {
      // Discover which approved tables the changeset touches using SQLite's own decoder
      // before staging any rows. On any unexpected table or parse failure, fall back to all tables.
      const affected = new Set<string>();
      let fallback = false;
      try {
        const scanned = shadow!.applyChangeset(input.changeset, {
          filter: (name) => {
            if (input.tables.includes(name)) affected.add(name);
            else fallback = true;
            return false;
          },
        });
        if (!scanned) fallback = true;
      } catch {
        fallback = true;
      }
      const scopedTables = fallback
        ? input.tables
        : input.tables.filter((name) => affected.has(name));
      const staged = scopedTables.map((name) => ({
        name,
        columns: stageTable(database, shadow!, name, () => steps.progress(staging)),
      }));
      let forbidden = false;
      const applied = shadow!.applyChangeset(input.changeset, {
        filter: (name) => {
          const allowed = scopedTables.includes(name);
          if (!allowed) forbidden = true;
          return allowed;
        },
        onConflict: () => constants.SQLITE_CHANGESET_ABORT,
      });
      if (!applied || forbidden)
        reject("invalid_changeset", "dohc cannot reapply this saved change to the Collection.");
      return staged;
    });
    steps.progress("saving the reapplied records");
    shadow.exec("COMMIT");

    // Replay restores accepted predicates; structural constraints and generated columns still apply.
    const triggers = database
      .prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger'")
      .all();
    database.exec("PRAGMA foreign_keys=OFF; PRAGMA ignore_check_constraints=ON; BEGIN IMMEDIATE");
    try {
      steps.progress(rebuilding);
      for (const trigger of triggers) database.exec(`DROP TRIGGER ${quote(String(trigger.name))}`);
      const intact = steps.datasetCheck(bytes, () => {
        for (const table of tables) database.exec(`DELETE FROM ${quote(table.name)}`);
        for (const table of tables)
          copyRows(shadow!, database, table.name, table.columns, () => steps.progress(rebuilding));
        return (
          input.checkForeignKeys === false ||
          database.prepare("PRAGMA foreign_key_check").iterate().next().done
        );
      });
      if (!intact)
        reject("invalid_changeset", "The saved change breaks a foreign key between records.");
      for (const trigger of triggers) database.exec(String(trigger.sql));
      steps.progress("saving the rebuilt Collection");
      commit();
      database.exec("COMMIT");
    } catch (error) {
      if (database.isTransaction) database.exec("ROLLBACK");
      throw error;
    } finally {
      database.exec("PRAGMA foreign_keys=ON; PRAGMA ignore_check_constraints=OFF");
    }
  } finally {
    shadow?.close();
    for (const file of [path, path + "-journal"]) {
      try {
        unlinkSync(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
}
