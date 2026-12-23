import type { DatabaseSync, StatementSync } from "node:sqlite";
import { DatasetChangeFactsError, decodeChangeset } from "./dataset-change-facts.js";
import type { ChangesetRow } from "./dataset-change-facts.js";
import { sqlTokens } from "./guest.js";
import { databaseBytes } from "./persistent-protocol.js";

// Whether foreign keys still hold after some changes, given that they held before.
//
// A change can break a key in two ways: a row it wrote links to nothing, or a row it left alone linked to a parent
// it removed. This looks up only those rows. Where the changed rows can't settle it, the child table gets the whole
// `PRAGMA foreign_key_check`, so the answer always matches that pragma's.

// Looking up a changed row costs more than reading a row in a scan. The two cost about the same when the changes are
// 1/32 of the data. Switching at half that leaves room for tables with many keys.
const SCAN_SHARE = 1 / 64;

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
// SQLite ignores case in names for ASCII letters only.
const fold = (name: string) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

interface TableInfo {
  name: string;
  /** Each column's declared type, by folded name. */
  types: Map<string, string>;
  strict: boolean;
  /** Primary key columns, in key order. */
  primaryKey: string[];
  /** Folded names of the columns a changeset records, in its order. */
  recorded: string[];
  /** Whether a column or key may compare text by a rule other than its exact bytes. */
  collates: boolean;
  /** Whether an index names a column twice. SQLite can then link by other columns than a key declares. */
  repeats: boolean;
  /** Folded leading columns of each index that covers every row and compares exact bytes. */
  indexes: string[][];
}
interface ForeignKey {
  child: TableInfo;
  /** Where a changeset of the child holds its primary key. */
  childKey: number[];
  /** Finds a child row by its primary key, and whether its parent is missing. Absent when that could take a scan or compare differently. */
  dangling: StatementSync | undefined;
  parent: TableInfo | undefined;
  /** Where a changeset of the parent holds the referenced columns. -1 for one it leaves out, such as a generated column. */
  parentKey: number[];
  /** Finds a child still linked to a parent key that is gone. Absent when that could take a scan or compare differently. */
  orphaned: StatementSync | undefined;
}

function tableInfo(
  db: DatabaseSync,
  name: string,
  recorded: readonly string[],
  sql: string,
): TableInfo {
  const info = db.prepare(`PRAGMA table_xinfo(${quote(name)})`).all();
  const primaryKey = info
    .filter((column) => Number(column.pk) > 0)
    .sort((a, b) => Number(a.pk) - Number(b.pk))
    .map((column) => String(column.name));
  const list = db.prepare(`PRAGMA index_list(${quote(name)})`).all();
  let repeats = false;
  const indexes = list
    .filter((index) => index.partial === 0)
    .map((index) => {
      const keys = db
        .prepare(`PRAGMA index_xinfo(${quote(String(index.name))})`)
        .all()
        .filter((key) => key.key === 1);
      repeats ||= new Set(keys.map((key) => key.cid)).size < keys.length;
      const usable = keys.findIndex((key) => key.name === null || key.coll !== "BINARY");
      return keys.slice(0, usable < 0 ? undefined : usable).map((key) => fold(String(key.name)));
    });
  // An INTEGER PRIMARY KEY is the table's own order, so SQLite lists no index for it.
  if (!list.some((index) => index.origin === "pk")) indexes.push(primaryKey.map(fold));
  return {
    name,
    types: new Map(
      info.map((column) => [fold(String(column.name)), String(column.type).toUpperCase()]),
    ),
    strict: db
      .prepare(`PRAGMA table_list(${quote(name)})`)
      .all()
      .some((table) => table.schema === "main" && table.strict === 1),
    primaryKey,
    recorded: recorded.map(fold),
    collates: sqlTokens(sql).some((token) => !token.quoted && token.value === "collate"),
    repeats,
    indexes,
  };
}

/** Whether an index finds rows by all of `columns` at once. A key can name a column twice. */
function indexed(table: TableInfo, columns: string[]): boolean {
  const { size } = new Set(columns);
  return table.indexes.some((index) =>
    columns.every((column) => index.slice(0, size).includes(column)),
  );
}

/** Prepares a lookup, unless its key has too many columns for one statement. */
function lookup(db: DatabaseSync, sql: string): StatementSync | undefined {
  try {
    return db.prepare(sql);
  } catch {
    return undefined;
  }
}

function foreignKeys(db: DatabaseSync, tables: ReadonlyMap<string, TableInfo>): ForeignKey[] {
  return [...tables.values()].flatMap((child) => {
    const byId = Map.groupBy(
      db.prepare(`PRAGMA foreign_key_list(${quote(child.name)})`).all(),
      (row) => Number(row.id),
    );
    return [...byId.values()].map((rows): ForeignKey => {
      rows.sort((a, b) => Number(a.seq) - Number(b.seq));
      const childKey = child.primaryKey.map((column) => child.recorded.indexOf(fold(column)));
      const parent = tables.get(fold(String(rows[0]!.table)));
      // No lookup can settle these, and any change to the parent could matter.
      if (!parent || parent.repeats)
        return {
          child,
          childKey,
          dangling: undefined,
          parent,
          parentKey: [-1],
          orphaned: undefined,
        };
      const from = rows.map((row) => String(row.from));
      const to = rows.map((row, index) =>
        row.to === null ? parent.primaryKey[index]! : String(row.to),
      );
      const all = (conditions: string[]) => conditions.join(" AND ");
      const exact = !child.collates && !parent.collates;
      // A key compares by its parent column's type. The + stops the child column's type from joining in.
      const dangling = exact
        ? lookup(
            db,
            `SELECT ${all([
              ...from.map((column) => `c.${quote(column)} IS NOT NULL`),
              `NOT EXISTS (SELECT 1 FROM ${quote(parent.name)} AS p WHERE ${all(
                to.map((column, index) => `p.${quote(column)}=+c.${quote(from[index]!)}`),
              )})`,
            ])} AS broken FROM ${quote(child.name)} AS c WHERE ${all(
              child.primaryKey.map((column) => `c.${quote(column)}=?`),
            )}`,
          )
        : undefined;
      // Only when both sides compare alike does the old parent key find every child that matched it.
      const alike =
        exact &&
        child.strict === parent.strict &&
        from.every(
          (column, index) => child.types.get(fold(column)) === parent.types.get(fold(to[index]!)),
        );
      const orphaned =
        alike && indexed(child, from.map(fold))
          ? lookup(
              db,
              `SELECT 1 WHERE EXISTS (SELECT 1 FROM ${quote(child.name)} AS c WHERE ${all(
                from.map((column, index) => `c.${quote(column)}=?${index + 1}`),
              )}) AND NOT EXISTS (SELECT 1 FROM ${quote(parent.name)} AS p WHERE ${all(
                to.map((column, index) => `p.${quote(column)}=?${index + 1}`),
              )})`,
            )
          : undefined;
      return {
        child,
        childKey,
        dangling,
        parent,
        parentKey: to.map((column) => parent.recorded.indexOf(fold(column))),
        orphaned,
      };
    });
  });
}

/** The values at `positions`, or undefined when the record lacks one or holds a null there. */
function valuesAt(record: ChangesetRow["old"], positions: number[]) {
  const values = positions.map((position) => record[position]);
  return values.every((value) => value !== undefined && value !== null) ? values : undefined;
}

/**
 * Checks foreign keys in a database whose schema stays fixed. `columns` lists each table's columns in the order a
 * changeset records them.
 */
export function createForeignKeyCheck(
  db: DatabaseSync,
  tables: readonly string[],
  columns: Readonly<Record<string, readonly string[]>>,
) {
  let keys: ForeignKey[] | undefined;
  let infos: Map<string, TableInfo>;
  // ON CONFLICT REPLACE can remove a row that no change names.
  let replaces = false;
  function load(): ForeignKey[] {
    const select = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?");
    infos = new Map(
      tables.map((name) => {
        const sql = String(select.get(name)?.sql);
        const tokens = sqlTokens(sql);
        replaces ||= tokens.some(
          (token, index) => token.value === "conflict" && tokens[index + 1]?.value === "replace",
        );
        return [fold(name), tableInfo(db, name, columns[name]!, sql)];
      }),
    );
    return foreignKeys(db, infos);
  }
  const scan = (children: Iterable<string>) => {
    for (const child of children) {
      const broken = db.prepare(`PRAGMA foreign_key_check(${quote(child)})`);
      // It returns the row's ID, which can be too large for a JavaScript number.
      broken.setReadBigInts(true);
      if (broken.get()) return false;
    }
    return true;
  };
  return {
    /** Reads every row of `children`. */
    scan: (children: readonly string[] = tables) => scan(children),
    /**
     * Whether every key of `children` holds, given that all of them held before `changesets`, and that the database
     * now holds those changesets' result.
     */
    holdsAfter(changesets: readonly Uint8Array[], children: readonly string[] = tables): boolean {
      keys ??= load();
      const checked = keys.filter((key) => children.includes(key.child.name));
      if (!checked.length) return true;
      const bytes = changesets.reduce((sum, changeset) => sum + changeset.byteLength, 0);
      if (replaces || bytes > databaseBytes(db) * SCAN_SHARE) return scan(children);
      const unsettled = new Set<string>();
      try {
        for (const changeset of changesets)
          for (const row of decodeChangeset(changeset)) {
            const table = infos.get(fold(row.table));
            if (!table || table.recorded.length !== row.primaryKey.length) return scan(children);
            for (const key of checked) {
              if (unsettled.has(key.child.name)) continue;
              if (key.child === table && row.operation !== "delete") {
                const id = valuesAt(row.operation === "insert" ? row.new : row.old, key.childKey);
                const found = id && key.dangling?.get(...id);
                // A column can store a key as another value than the change gave, and a later change can remove the row.
                if (!found) unsettled.add(key.child.name);
                else if (found.broken) return false;
              }
              if (
                key.parent === table &&
                (row.operation === "delete" ||
                  (row.operation === "update" &&
                    key.parentKey.some(
                      (position) => position < 0 || row.new[position] !== undefined,
                    )))
              ) {
                // No child links to a key that holds a null.
                if (key.parentKey.some((position) => row.old[position] === null)) continue;
                const old = valuesAt(row.old, key.parentKey);
                if (!old || !key.orphaned) unsettled.add(key.child.name);
                else if (key.orphaned.get(...old)) return false;
              }
            }
          }
      } catch (error) {
        // The decoder refuses some bytes SQLite accepts, such as text that is not UTF-8.
        if (!(error instanceof DatasetChangeFactsError)) throw error;
        return scan(children);
      }
      return scan(unsettled);
    },
  };
}
