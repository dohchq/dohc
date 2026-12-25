import { closeSync, openSync, rmSync } from "node:fs";
import { join } from "node:path";
import { sqliteFilePath } from "./sqlite-path.js";
import { DatabaseSync } from "node:sqlite";
import { AppBackendLimitError, appBackendLimit } from "@dohc/security-contract/app-backend";
import { decodeChangeset } from "./dataset-change-facts.js";
import { AppBackendRuntimeError, SQLITE_HARD_HEAP_LIMIT_BYTES } from "./protocol.js";
import { databaseBytes, HEARTBEAT_ROWS } from "./persistent-protocol.js";
import type { DatasetCursor } from "./persistent-protocol.js";

// Disposable search indexes of a worker's records, for ctx.search.
//
// The full-text index lives in search.sqlite beside app.sqlite, on its own
// connection, so app SQL never reaches it, and no changeset, checkpoint,
// journal, or recovery copy includes it. Vector search keeps one in-memory slab
// of normalized vectors per column. The worker directory is new on every open,
// so each index is built at its first search after an open and dropped with
// the worker. Commits queue their changesets, and the next search applies them
// to every index built, so indexing never runs on a commit's path. The records
// are never touched.

const SEARCH_RESULT_LIMIT = 100;
const QUERY_CHARS = 256;
const QUERY_TERMS = 16;
const VECTOR_DIMENSIONS = 4096;
// All slabs together. A slab row also holds its ID and its slot, which ROW_BYTES allows for.
const VECTOR_BYTES = 32 * 1024 * 1024;
const ROW_BYTES = 96;
// Reciprocal Rank Fusion's constant: a result's share is 1 / (RRF_K + rank).
const RRF_K = 60;
// Changesets waiting for the next search. A larger backlog costs less to rebuild.
const QUEUE_BYTES = 8 * 1024 * 1024;
const QUEUE_COMMITS = 4096;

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
  /** Text columns, for full-text search. */
  columns: string[];
  /** ANY columns, which hold vectors in a Collection's generated schema. */
  vectors: string[];
}
type RecordId = string | number;
interface Hit {
  id: RecordId;
  score: number;
}
interface Slab {
  table: number;
  column: string;
  /** Fixed by the first vector found. */
  dimensions: number | undefined;
  rows: Float32Array[];
  ids: RecordId[];
  slots: Map<RecordId, number>;
}

/** Each approved table with a one-column primary key, and its other text and vector columns. */
export function searchSpec(db: DatabaseSync, tables: readonly string[]): IndexedTable[] {
  return tables.flatMap((table) => {
    // table_xinfo also lists generated columns, which operations can read.
    const info = db.prepare(`PRAGMA table_xinfo(${quote(table)})`).all();
    const keys = info.filter((column) => Number(column.pk) > 0);
    const others = info.filter((column) => Number(column.pk) === 0);
    const columns = others
      .filter((column) => /CHAR|CLOB|TEXT/i.test(String(column.type)))
      .map((column) => String(column.name));
    const vectors = others
      .filter((column) => String(column.type).toUpperCase() === "ANY")
      .map((column) => String(column.name));
    return keys.length === 1 && (columns.length || vectors.length)
      ? [{ table, key: String(keys[0].name), columns, vectors }]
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

/** A record ID JSON carries exactly, or undefined for one never returned, such as a blob or an unsafe integer. */
function recordId(value: unknown): RecordId | undefined {
  if (typeof value === "bigint")
    return Number.isSafeInteger(Number(value)) ? Number(value) : undefined;
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value))
    ? value
    : undefined;
}

/** A JSON array of finite numbers, scaled to length 1, or undefined. */
function unitVector(value: unknown, dimensions?: number): Float32Array | undefined {
  let parsed = value;
  if (typeof value === "string")
    try {
      parsed = JSON.parse(value);
    } catch {
      return undefined;
    }
  if (
    !Array.isArray(parsed) ||
    !parsed.length ||
    (dimensions !== undefined && parsed.length !== dimensions)
  )
    return undefined;
  let sum = 0;
  for (const item of parsed) {
    if (typeof item !== "number" || !Number.isFinite(item)) return undefined;
    sum += item * item;
  }
  const norm = Math.sqrt(sum);
  if (!(norm > 0) || !Number.isFinite(norm)) return undefined;
  const unit = new Float32Array(parsed.length);
  for (let i = 0; i < parsed.length; i++) unit[i] = parsed[i] / norm;
  return unit;
}

function options(value: unknown, allowed: string[], call: string): Record<string, unknown> {
  const result = value ?? {};
  if (
    typeof result !== "object" ||
    Array.isArray(result) ||
    Object.keys(result).some((key) => !allowed.includes(key))
  )
    refuse(`${call} options are ${allowed.join(", ")}.`);
  return result as Record<string, unknown>;
}

function limitOf(value: unknown): number {
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < 1 ||
    (value as number) > SEARCH_RESULT_LIMIT
  )
    refuse(`Choose a search limit from 1 to ${SEARCH_RESULT_LIMIT}.`);
  return value as number;
}

/** Ranks by score, best first, then by record ID. */
function byScore(a: Hit, b: Hit): number {
  return b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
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
  const textTables = new Set<number>();
  const slabs = new Map<string, Slab>();
  let vectorBytes = 0;
  // The commit the built indexes hold, and the changesets committed since.
  let at: DatasetCursor | undefined;
  let queue: Uint8Array[] = [];
  let queued = 0;
  // A full-text index that failed stays off until the worker closes. Vector search is unaffected.
  let unavailable: AppBackendRuntimeError | AppBackendLimitError | undefined;

  function drop(): void {
    const open = index;
    index = at = undefined;
    textTables.clear();
    slabs.clear();
    vectorBytes = 0;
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
      const id = recordId(row[key]);
      if (id === undefined) return;
      const { lastInsertRowid } = map.run(id);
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
  function build(app: DatabaseSync, table: number): void {
    if (!index) {
      closeSync(openSync(path, "wx", 0o600));
      index = new DatabaseSync(sqliteFilePath(path), { allowExtension: false });
      const pageSize = Number(index.prepare("PRAGMA page_size").get()!.page_size);
      // Synchronous goes off first, or the change to WAL waits for the disk.
      index.exec(
        `PRAGMA trusted_schema=OFF; PRAGMA synchronous=OFF; PRAGMA journal_mode=WAL; PRAGMA temp_store=MEMORY; PRAGMA max_page_count=${Math.floor((2 * input.databaseBytes) / pageSize)};`,
      );
    }
    const { columns } = input.spec[table]!;
    index.exec(
      `BEGIN; CREATE TABLE fts_map_${table}(rowid INTEGER PRIMARY KEY, record_id NOT NULL UNIQUE);` +
        `CREATE VIRTUAL TABLE fts_${table} USING fts5(${columns.map((_, i) => `c${i}`).join(",")}, tokenize='unicode61 remove_diacritics 2', content='', contentless_delete=1)`,
    );
    writeRows(app, table);
    index.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE);");
    textTables.add(table);
  }
  function forgetVector(slab: Slab, id: RecordId | undefined): void {
    const slot = id === undefined ? undefined : slab.slots.get(id);
    if (slot === undefined) return;
    const last = slab.rows.length - 1;
    slab.rows[slot] = slab.rows[last]!;
    slab.ids[slot] = slab.ids[last]!;
    slab.slots.set(slab.ids[slot]!, slot);
    slab.rows.pop();
    slab.ids.pop();
    slab.slots.delete(id!);
    vectorBytes -= slab.dimensions! * 4 + ROW_BYTES;
  }
  function addVector(slab: Slab, row: Record<string, unknown>, key: string): void {
    const id = recordId(row[key]);
    const vector = id === undefined ? undefined : unitVector(row[slab.column], slab.dimensions);
    if (!vector) return;
    slab.dimensions = vector.length;
    const bytes = vector.length * 4 + ROW_BYTES;
    if (vectorBytes + bytes > VECTOR_BYTES)
      throw new AppBackendLimitError(
        appBackendLimit("Vector search", VECTOR_BYTES, vectorBytes + bytes, "bytes", true),
      );
    vectorBytes += bytes;
    slab.slots.set(id!, slab.rows.length);
    slab.rows.push(vector);
    slab.ids.push(id!);
  }
  /** Loads a column's vectors, or, given changed IDs, reloads those records. */
  function writeVectors(app: DatabaseSync, slab: Slab, ids?: Iterable<unknown>): void {
    const { key, table: name } = input.spec[slab.table]!;
    const read = app.prepare(
      `SELECT ${quote(key)},${quote(slab.column)} FROM ${quote(name)}${ids ? ` WHERE ${quote(key)}=?` : ""}`,
    );
    read.setReadBigInts(true);
    if (!ids) {
      let rows = 0;
      for (const row of read.iterate()) {
        addVector(slab, row, key);
        if (++rows % HEARTBEAT_ROWS === 0) input.progress("building the search index");
      }
      return;
    }
    for (const id of ids) {
      forgetVector(slab, recordId(id));
      const row = read.get(id as string | bigint);
      // Under a NOCASE or RTRIM key, the changed key can differ from the one the record holds.
      if (row && row[key] !== id) forgetVector(slab, recordId(row[key]));
      if (row) addVector(slab, row, key);
    }
  }
  function catchUp(app: DatabaseSync): void {
    const changed = input.spec.map(() => new Set<unknown>());
    for (const changeset of queue)
      for (const row of decodeChangeset(changeset)) {
        const table = input.spec.findIndex((entry) => entry.table === row.table);
        const values = row.operation === "insert" ? row.new : row.old;
        if (table >= 0) changed[table]!.add(values[row.primaryKey.indexOf(true)]);
      }
    if (index && changed.some((ids, table) => ids.size && textTables.has(table))) {
      index.exec("BEGIN");
      for (const table of textTables)
        if (changed[table]!.size) writeRows(app, table, changed[table]);
      index.exec("COMMIT");
    }
    for (const slab of slabs.values())
      if (changed[slab.table]!.size) writeVectors(app, slab, changed[slab.table]);
  }
  /** Brings every built index to cursor, then builds the one asked for if it isn't built. */
  function prepare(
    cursor: DatasetCursor,
    budget: <T>(bytes: number, run: () => T) => T,
    built: () => boolean,
    create: (app: DatabaseSync) => void,
  ): void {
    const current =
      !queue.length && at?.revision === cursor.revision && at.digest === cursor.digest;
    if (current && built()) return;
    // The app connection reads the last commit, which a read-only operation leaves as the cursor's records.
    const app = new DatabaseSync(sqliteFilePath(input.appPath), {
      readOnly: true,
      allowExtension: false,
    });
    try {
      app.exec("PRAGMA trusted_schema=OFF; BEGIN");
      budget(databaseBytes(app) + queued, () => {
        input.progress("building the search index");
        if (!current) {
          // Every commit since the indexes' revision queued its changeset. Anything else, or a
          // change catch-up can't read, drops them, and each rebuilds at its next search.
          if (queue.length && at && at.revision + queue.length === cursor.revision)
            try {
              catchUp(app);
            } catch {
              drop();
            }
          else drop();
          at = { ...cursor };
          queue = [];
          queued = 0;
        }
        if (!built()) create(app);
      });
    } finally {
      app.close();
    }
  }
  /** Runs the index work, giving its wall time back to the operation even when it fails. */
  function timed(paused: (ms: number) => void, run: () => void): void {
    const started = performance.now();
    try {
      run();
    } finally {
      paused(performance.now() - started);
    }
  }

  function fts(
    table: unknown,
    query: unknown,
    value: unknown,
    granted: readonly string[],
    cursor: DatasetCursor,
    budget: <T>(bytes: number, run: () => T) => T,
    paused: (ms: number) => void,
  ): Hit[] {
    const entry = granted.some((name) => same(name, table as string))
      ? input.spec.findIndex((item) => same(item.table, table as string))
      : refuse(
          `ctx.search can't search ${named(table)}: it isn't one of the tables this operation can use.`,
        );
    if (typeof query !== "string") refuse("ctx.search.fts takes a table name and search text.");
    if (entry < 0 || !input.spec[entry]!.columns.length)
      refuse(`${named(table)} has no text columns to search, or no one-column primary key.`);
    const {
      columns,
      limit = 20,
      prefix = false,
    } = options(value, ["columns", "limit", "prefix"], "ctx.search.fts");
    if ((query as string).length > QUERY_CHARS || (query as string).includes("\0"))
      refuse(`A search is text of up to ${QUERY_CHARS} characters.`);
    if ((query as string).split(/\s+/).filter(Boolean).length > QUERY_TERMS)
      refuse(`A search has at most ${QUERY_TERMS} words.`);
    limitOf(limit);
    if (typeof prefix !== "boolean") refuse("prefix is true or false.");
    if (columns !== undefined && (!Array.isArray(columns) || !columns.length))
      refuse("columns lists at least one text column.");
    const spec = input.spec[entry]!;
    const indexes = (columns as unknown[] | undefined)?.map((name) => {
      const found = spec.columns.findIndex((column) => same(name, column));
      return found < 0
        ? refuse(
            `${named(name)} isn't a text column ctx.search.fts can search in ${named(spec.table)}.`,
          )
        : found;
    });
    if (!(query as string).trim()) return [];
    if (unavailable) throw unavailable;
    timed(paused, () => {
      try {
        prepare(
          cursor,
          budget,
          () => textTables.has(entry),
          (app) => build(app, entry),
        );
      } catch (error) {
        fail(error);
      }
    });
    try {
      return index!
        .prepare(
          `SELECT m.record_id AS id, -bm25(fts_${entry}) AS score FROM fts_${entry} f JOIN fts_map_${entry} m ON m.rowid=f.rowid WHERE fts_${entry} MATCH ? ORDER BY bm25(fts_${entry}), m.record_id LIMIT ?`,
        )
        .all(
          ftsQuery(query as string, indexes && [...new Set(indexes)], prefix as boolean),
          limit as number,
        ) as unknown as Hit[];
    } catch (error) {
      return fail(error);
    }
  }

  function vector(
    table: unknown,
    column: unknown,
    query: unknown,
    value: unknown,
    granted: readonly string[],
    cursor: DatasetCursor,
    budget: <T>(bytes: number, run: () => T) => T,
    paused: (ms: number) => void,
  ): Hit[] {
    const entry = granted.some((name) => same(name, table as string))
      ? input.spec.findIndex((item) => same(item.table, table as string))
      : refuse(
          `ctx.search can't search ${named(table)}: it isn't one of the tables this operation can use.`,
        );
    const name =
      entry < 0 ? undefined : input.spec[entry]!.vectors.find((item) => same(column, item));
    if (name === undefined)
      refuse(
        `${named(column)} isn't a vector column ctx.search.vector can search in ${named(table)}.`,
      );
    const { limit = 20 } = options(value, ["limit"], "ctx.search.vector");
    limitOf(limit);
    const length = Array.isArray(query)
      ? query.length
      : refuse("A search vector is an array of numbers.");
    if (length > VECTOR_DIMENSIONS)
      refuse(`A search vector has at most ${VECTOR_DIMENSIONS} numbers. This one has ${length}.`);
    const unit = unitVector(query);
    if (!unit) refuse("A search vector holds finite numbers, and not only zeros.");
    const key = `${entry}:${name}`;
    timed(paused, () =>
      prepare(
        cursor,
        budget,
        () => slabs.has(key),
        (app) => {
          const slab: Slab = {
            table: entry,
            column: name!,
            dimensions: undefined,
            rows: [],
            ids: [],
            slots: new Map(),
          };
          try {
            writeVectors(app, slab);
          } catch (error) {
            vectorBytes -= slab.rows.length * ((slab.dimensions ?? 0) * 4 + ROW_BYTES);
            throw error;
          }
          slabs.set(key, slab);
        },
      ),
    );
    const slab = slabs.get(key)!;
    if (slab.dimensions === undefined) return [];
    if (unit!.length !== slab.dimensions)
      refuse(
        `${named(name)} holds vectors of ${slab.dimensions} numbers. This one has ${unit!.length}.`,
      );
    // Scoring is the operation's own work, so it counts against its time and CPU.
    const best: Hit[] = [];
    for (let row = 0; row < slab.rows.length; row++) {
      const stored = slab.rows[row]!;
      let score = 0;
      for (let i = 0; i < stored.length; i++) score += stored[i]! * unit![i]!;
      const hit = { id: slab.ids[row]!, score };
      if (best.length === limit && byScore(hit, best[best.length - 1]!) >= 0) continue;
      let at = best.length;
      while (at > 0 && byScore(hit, best[at - 1]!) < 0) at--;
      best.splice(at, 0, hit);
      if (best.length > (limit as number)) best.pop();
    }
    return best;
  }

  return {
    /**
     * Serves one ctx.search call, ["fts", table, query, options], ["vector", table, column, vector, options],
     * or ["hybrid", table, options], at cursor. paused gets the wall time spent on the indexes, even when it fails.
     */
    search(
      args: unknown[],
      granted: readonly string[],
      cursor: DatasetCursor,
      budget: <T>(bytes: number, run: () => T) => T,
      paused: (ms: number) => void,
    ): Hit[] {
      const [kind, table] = args;
      if (typeof table !== "string") refuse("ctx.search takes a table name first.");
      if (kind === "fts") return fts(table, args[2], args[3], granted, cursor, budget, paused);
      if (kind === "vector")
        return vector(table, args[2], args[3], args[4], granted, cursor, budget, paused);
      const {
        query = "",
        column,
        vector: near,
        limit = 20,
        columns,
        prefix,
      } = options(
        args[2],
        ["query", "column", "vector", "limit", "columns", "prefix"],
        "ctx.search.hybrid",
      );
      limitOf(limit);
      if (column === undefined || near === undefined)
        refuse("ctx.search.hybrid takes query, column, and vector.");
      // Each list ranks its best 100; a record's score adds 1 / (RRF_K + rank) from each list it is in.
      const lists = [
        fts(
          table,
          query,
          { columns, prefix, limit: SEARCH_RESULT_LIMIT },
          granted,
          cursor,
          budget,
          paused,
        ),
        vector(
          table,
          column,
          near,
          { limit: SEARCH_RESULT_LIMIT },
          granted,
          cursor,
          budget,
          paused,
        ),
      ];
      const scores = new Map<RecordId, number>();
      for (const list of lists)
        list.forEach((hit, rank) =>
          scores.set(hit.id, (scores.get(hit.id) ?? 0) + 1 / (RRF_K + rank + 1)),
        );
      return [...scores]
        .map(([id, score]) => ({ id, score }))
        .sort(byScore)
        .slice(0, limit as number);
    },
    /** Called after each canonical commit. It never throws into the commit. */
    record(changeset: Uint8Array): void {
      if (!index && !slabs.size) return;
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
      textTables.clear();
      slabs.clear();
    },
  };
}
