import { closeSync, openSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AppBackendLimitError, appBackendLimit } from "@dohc/security-contract/app-backend";
import { decodeChangeset } from "./dataset-change-facts.js";
import { AppBackendRuntimeError, SQLITE_HARD_HEAP_LIMIT_BYTES } from "./protocol.js";
import { databaseBytes, HEARTBEAT_ROWS } from "./persistent-protocol.js";
import type { DatasetCursor } from "./persistent-protocol.js";

// A disposable full-text index of a worker's records, for ctx.search.fts.
//
// It lives in search.sqlite beside app.sqlite, on its own connection, so app SQL
// never reaches it, and no changeset, checkpoint, journal, or recovery copy
// includes it. The worker directory is new on every open, so the index is built
// at the first search after an open and dropped with the worker. Commits queue
// their changesets, and the next search applies them, so indexing never runs on
// a commit's path. Any failure drops the file and leaves search unavailable
// until the worker closes; the records are never touched.

const SEARCH_RESULT_LIMIT = 100;
const QUERY_CHARS = 256;
const QUERY_TERMS = 16;
// Changesets waiting for the next search. A larger backlog costs less to rebuild.
const QUEUE_BYTES = 8 * 1024 * 1024;
const QUEUE_COMMITS = 4096;
const OPTIONS = ["columns", "limit", "prefix"];

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const refuse = (message: string): never => {
  throw new AppBackendRuntimeError({ code: "invalid_input", message });
};
// A caller-chosen name, short enough for a refusal message.
const named = (value: unknown) => JSON.stringify(String(value).slice(0, 64));
const same = (a: unknown, b: string) =>
  typeof a === "string" && a.toLowerCase() === b.toLowerCase();

interface IndexedTable {
  table: string;
  key: string;
  columns: string[];
}
interface SearchRequest {
  table: string;
  query: string;
  options: unknown;
}

/** Each approved table with a one-column primary key, and its other text columns. */
export function searchSpec(db: DatabaseSync, tables: readonly string[]): IndexedTable[] {
  return tables.flatMap((table) => {
    // table_xinfo also lists generated columns, which operations can read.
    const info = db.prepare(`PRAGMA table_xinfo(${quote(table)})`).all();
    const keys = info.filter((column) => Number(column.pk) > 0);
    const columns = info
      .filter((column) => Number(column.pk) === 0 && /CHAR|CLOB|TEXT/i.test(String(column.type)))
      .map((column) => String(column.name));
    return keys.length === 1 && columns.length
      ? [{ table, key: String(keys[0].name), columns }]
      : [];
  });
}

/** Terms as FTS5 strings, so no input is read as FTS5 syntax. */
export function ftsQuery(query: string, columns: number[] | undefined, prefix: boolean): string {
  const match = query
    .split(/\s+/)
    .filter(Boolean)
    .map((term) => `"${term.replaceAll('"', '""')}"${prefix ? "*" : ""}`)
    .join(" ");
  return columns ? `{${columns.map((index) => `c${index}`).join(" ")}} : (${match})` : match;
}

/** Refuses a request the index can never serve, before any index work. */
function check(spec: IndexedTable[], request: SearchRequest, granted: readonly string[]) {
  if (!granted.some((name) => same(name, request.table)))
    refuse(
      `ctx.search.fts can't search ${named(request.table)}: it isn't one of the tables this operation can use.`,
    );
  const table = spec.findIndex((entry) => same(entry.table, request.table));
  if (table < 0)
    refuse(`${named(request.table)} has no text columns to search, or no one-column primary key.`);
  const options = request.options ?? {};
  if (
    typeof options !== "object" ||
    Array.isArray(options) ||
    Object.keys(options).some((key) => !OPTIONS.includes(key))
  )
    refuse("ctx.search.fts options are columns, limit, and prefix.");
  const { columns, limit = 20, prefix = false } = options as Record<string, unknown>;
  if (request.query.length > QUERY_CHARS || request.query.includes("\0"))
    refuse(`A search is text of up to ${QUERY_CHARS} characters.`);
  if (request.query.split(/\s+/).filter(Boolean).length > QUERY_TERMS)
    refuse(`A search has at most ${QUERY_TERMS} words.`);
  if (
    !Number.isSafeInteger(limit) ||
    (limit as number) < 1 ||
    (limit as number) > SEARCH_RESULT_LIMIT
  )
    refuse(`Choose a search limit from 1 to ${SEARCH_RESULT_LIMIT}.`);
  if (typeof prefix !== "boolean") refuse("prefix is true or false.");
  if (columns !== undefined && (!Array.isArray(columns) || !columns.length))
    refuse("columns lists at least one text column.");
  const entry = spec[table]!;
  const indexes = (columns as unknown[] | undefined)?.map((name) => {
    const found = entry.columns.findIndex((column) => same(name, column));
    return found < 0
      ? refuse(
          `${named(name)} isn't a text column ctx.search.fts can search in ${named(entry.table)}.`,
        )
      : found;
  });
  return {
    table,
    match: ftsQuery(request.query, indexes && [...new Set(indexes)], prefix as boolean),
    limit: limit as number,
  };
}

export function createSearchSidecar(input: {
  directory: string;
  appPath: string;
  spec: IndexedTable[];
  databaseBytes: number;
  progress(step: string): void;
}) {
  const path = join(input.directory, "search.sqlite");
  let index: DatabaseSync | undefined;
  // The commit the index holds, and the changesets committed since.
  let at: DatasetCursor | undefined;
  let queue: Uint8Array[] = [];
  let queued = 0;
  let unavailable: AppBackendRuntimeError | AppBackendLimitError | undefined;

  function drop(): void {
    const open = index;
    index = at = undefined;
    queue = [];
    queued = 0;
    open?.close();
    for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
  }
  function fail(error: unknown): never {
    let used = 0;
    try {
      if (index) used = databaseBytes(index);
    } catch {}
    const { errcode } = error as { errcode?: number };
    // SQLITE_FULL: the index reached its page limit. SQLITE_NOMEM: SQLite's heap limit.
    unavailable =
      errcode === 13
        ? new AppBackendLimitError(
            appBackendLimit("Search index", 2 * input.databaseBytes, used, "bytes", true),
          )
        : errcode === 7
          ? new AppBackendLimitError(
              `Search exceeded its ${SQLITE_HARD_HEAP_LIMIT_BYTES / 2 ** 20} MiB SQLite memory limit.`,
            )
          : new AppBackendRuntimeError({
              code: "search_unavailable",
              message: "Search could not index this Collection. Try again later.",
            });
    try {
      drop();
    } catch {}
    throw unavailable;
  }
  function writeRows(app: DatabaseSync, table: number, ids?: Iterable<unknown>): void {
    const { key, columns, table: name } = input.spec[table]!;
    const read = app.prepare(
      `SELECT ${[key, ...columns].map(quote).join(",")} FROM ${quote(name)}${ids ? ` WHERE ${quote(key)}=?` : ""}`,
    );
    read.setReadBigInts(true);
    const map = index!.prepare(`INSERT INTO fts_map_${table}(record_id) VALUES(?)`);
    const text = index!.prepare(
      `INSERT INTO fts_${table}(rowid,${columns.map((_, i) => `c${i}`).join(",")}) VALUES(?${",?".repeat(columns.length)})`,
    );
    const remove = index!.prepare(`DELETE FROM fts_map_${table} WHERE record_id=? RETURNING rowid`);
    const removeText = index!.prepare(`DELETE FROM fts_${table} WHERE rowid=?`);
    let rows = 0;
    const add = (row: Record<string, unknown>) => {
      const id = row[key];
      // A key JSON can't carry exactly, such as a blob or an unsafe integer, is never a result.
      if (
        typeof id === "bigint"
          ? !Number.isSafeInteger(Number(id))
          : typeof id !== "string" && !Number.isFinite(id)
      )
        return;
      const { lastInsertRowid } = map.run(id as string | bigint | number);
      // Text affinity stores numbers as text, so only text and blobs reach here.
      text.run(
        lastInsertRowid,
        ...columns.map((column) =>
          typeof row[column] === "string" ? (row[column] as string) : null,
        ),
      );
      if (++rows % HEARTBEAT_ROWS === 0) input.progress("building the search index");
    };
    if (!ids) {
      for (const row of read.iterate()) add(row);
      return;
    }
    const forget = (id: unknown) => {
      const removed = remove.get(id as string | bigint);
      if (removed) removeText.run(removed.rowid as number);
    };
    for (const id of ids) {
      forget(id);
      const row = read.get(id as string | bigint);
      // Under a NOCASE or RTRIM key, the changed key can differ from the one the record holds.
      if (row && row[key] !== id) forget(row[key]);
      if (row) add(row);
    }
  }
  function build(app: DatabaseSync): void {
    drop();
    closeSync(openSync(path, "wx", 0o600));
    index = new DatabaseSync(path, { allowExtension: false });
    const pageSize = Number(index.prepare("PRAGMA page_size").get()!.page_size);
    index.exec(
      `PRAGMA trusted_schema=OFF; PRAGMA journal_mode=WAL; PRAGMA synchronous=OFF; PRAGMA temp_store=MEMORY; PRAGMA max_page_count=${Math.floor((2 * input.databaseBytes) / pageSize)}; BEGIN;`,
    );
    input.spec.forEach((entry, table) => {
      index!.exec(
        `CREATE TABLE fts_map_${table}(rowid INTEGER PRIMARY KEY, record_id NOT NULL UNIQUE);` +
          `CREATE VIRTUAL TABLE fts_${table} USING fts5(${entry.columns.map((_, i) => `c${i}`).join(",")}, tokenize='unicode61 remove_diacritics 2', content='', contentless_delete=1)`,
      );
      writeRows(app, table);
    });
    index.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE);");
  }
  function catchUp(app: DatabaseSync): void {
    const changed = input.spec.map(() => new Set<unknown>());
    for (const changeset of queue)
      for (const row of decodeChangeset(changeset)) {
        const table = input.spec.findIndex((entry) => entry.table === row.table);
        const values = row.operation === "insert" ? row.new : row.old;
        if (table >= 0) changed[table]!.add(values[row.primaryKey.indexOf(true)]);
      }
    index!.exec("BEGIN");
    changed.forEach((ids, table) => writeRows(app, table, ids));
    index!.exec("COMMIT");
  }
  /** Builds the index, or applies the queued commits, as of cursor. */
  function prepare(cursor: DatasetCursor, budget: <T>(bytes: number, run: () => T) => T): void {
    if (unavailable) throw unavailable;
    if (!queue.length && at?.revision === cursor.revision && at.digest === cursor.digest) return;
    // The app connection reads the last commit, which a read-only operation leaves as the cursor's records.
    const app = new DatabaseSync(input.appPath, { readOnly: true, allowExtension: false });
    try {
      app.exec("PRAGMA trusted_schema=OFF; BEGIN");
      budget(databaseBytes(app) + queued, () => {
        input.progress("building the search index");
        // Every commit since the index's revision queued its changeset. Anything else, or a
        // change catch-up can't read, rebuilds.
        if (queue.length && at && at.revision + queue.length === cursor.revision)
          try {
            catchUp(app);
          } catch {
            build(app);
          }
        else build(app);
      });
      at = { ...cursor };
      queue = [];
      queued = 0;
    } catch (error) {
      fail(error);
    } finally {
      app.close();
    }
  }

  return {
    /** Serves one ctx.search.fts call at cursor. paused gets the wall time spent on the index, even when it fails. */
    search(
      request: SearchRequest,
      granted: readonly string[],
      cursor: DatasetCursor,
      budget: <T>(bytes: number, run: () => T) => T,
      paused: (ms: number) => void,
    ) {
      const { table, match, limit } = check(input.spec, request, granted);
      if (!request.query.trim()) return [];
      const started = performance.now();
      try {
        prepare(cursor, budget);
      } finally {
        paused(performance.now() - started);
      }
      try {
        return index!
          .prepare(
            `SELECT m.record_id AS id, -bm25(fts_${table}) AS score FROM fts_${table} f JOIN fts_map_${table} m ON m.rowid=f.rowid WHERE fts_${table} MATCH ? ORDER BY bm25(fts_${table}), m.record_id LIMIT ?`,
          )
          .all(match, limit);
      } catch (error) {
        return fail(error);
      }
    },
    /** Called after each canonical commit. It never throws into the commit. */
    record(changeset: Uint8Array): void {
      if (!index) return;
      queue.push(changeset);
      queued += changeset.byteLength;
      if (queued > QUEUE_BYTES || queue.length > QUEUE_COMMITS)
        try {
          drop();
        } catch {}
    },
    close(): void {
      index?.close();
      index = undefined;
    },
  };
}
