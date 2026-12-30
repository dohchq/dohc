import {
  compiledQuickJS,
  locateRandomState,
  reseedRandomState,
  type Allocator,
} from "./quickjs.js";
import { createHash } from "node:crypto";
import { DatabaseSync, constants, type StatementSync } from "node:sqlite";
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  StaticLifetime,
} from "quickjs-emscripten-core";
import type { JSValue, JSValuePointer, QuickJSHandle } from "quickjs-emscripten-core";
import RELEASE_SYNC from "@jitl/quickjs-wasmfile-release-sync";
import {
  AppBackendRuntimeError,
  boundedText,
  DIAGNOSTIC_CHARS,
  SQLITE_HARD_HEAP_LIMIT_BYTES,
  withDiagnostic,
} from "./protocol.js";
import { AppBackendLimitError, appBackendLimit } from "@dohc/security-contract/app-backend";
import type { AppOperationRefusal, ChildRequest } from "./protocol.js";
import { quote, type OperationMetrics } from "./persistent-protocol.js";

export type GuestRequest = Omit<
  Extract<ChildRequest, { kind: "evaluate" }>,
  "kind" | "directory" | "database"
>;

export interface GuestOptions {
  // Reused connections retain counters from prior operations and host metadata writes.
  persistentConnection?: boolean;
  /** Full schema inventory for connection metadata; grants remain request.tables. */
  schemaTables?: readonly string[];
  /** The supervisor verified this Board read's generated rules and schema. */
  generatedBoardRead?: boolean;
  /** Serves ctx.search. Only a persistent worker has indexes; paused gets the wall time spent building them. */
  search?: (args: unknown[], tables: readonly string[], paused: (ms: number) => void) => unknown[];
}

interface AuthorizationOptions extends GuestOptions {
  initializing?: boolean;
}

const connectionCounters = new Set(["changes", "total_changes", "last_insert_rowid"]);
export const unsafeFunctions: ReadonlySet<string> = new Set([
  "load_extension",
  "readfile",
  "writefile",
  "edit",
  "fts3_tokenizer",
]);
const tableFunctions = ["json_each", "json_tree"];
const persistentRowidTables = new WeakMap<DatabaseSync, ReadonlySet<string>>();
const persistentPageIndexes = new WeakMap<DatabaseSync, ReadonlySet<string>>();
const updateColumns = new WeakMap<DatabaseSync, ReadonlyMap<string, ReadonlySet<string>>>();
const denials = new WeakMap<DatabaseSync, string>();
const notAllowed = "App operations can't run this kind of SQL statement.";
const implicitRowid =
  "Collection actions cannot use the implicit rowid. Use the table's primary key.";

// Recognize only plain generated tables. Even an exact index can inherit a custom
// collation, or contain mixed storage classes on a non-STRICT table.
function plainGroupColumns(sql: string, table: string, id: string): Set<string> | undefined {
  const lines = sql.split("\n");
  if (
    lines.shift() !== `CREATE TABLE "${table}" (` ||
    lines.pop() !== ") STRICT" ||
    lines.pop() !== '  "_record_version" INTEGER NOT NULL DEFAULT 1 CHECK ("_record_version" > 0)'
  )
    return;
  const key = `  "${id}"`;
  const text = new Set<string>();
  for (const line of lines) {
    if (
      line === `${key} TEXT NOT NULL PRIMARY KEY,` ||
      line ===
        `${key} REAL NOT NULL PRIMARY KEY CHECK ("${id}" BETWEEN -9007199254740991 AND 9007199254740991 AND "${id}"=CAST("${id}" AS INTEGER)),`
    )
      continue;
    const column = /^  "(\w+)" (TEXT|REAL)( NOT NULL)?,$/.exec(line);
    if (!column) return;
    if (column[2] === "TEXT") text.add(column[1]);
  }
  return text;
}

// Approved Collection operations are hashed verbatim. Choose an indexed plan at prepare time.
function collectionPageSql(
  sql: string,
  params: readonly unknown[],
  request: GuestRequest,
  indexes?: ReadonlySet<string>,
  generatedBoardRead?: boolean,
): string {
  if (!sql.endsWith(" LIMIT ?")) return sql;
  if (params.length === 1 && indexes?.size && sql.startsWith("SELECT DISTINCT ")) {
    // The desktop compiler wraps the generated rules in an IIFE. This prefix only
    // skips unrelated scripts. The SQL and physical schema must match independently.
    if (
      !request.readOnly ||
      !(
        request.source.startsWith("const definition = {") ||
        request.source.startsWith("(() => {\n  const definition = {")
      )
    )
      return sql;
    const [limit] = params;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 2 || limit > 9) return sql;
    const group =
      /^SELECT DISTINCT ("\w+") AS value FROM ("\w+") ORDER BY \1 ASC NULLS FIRST LIMIT \?$/.exec(
        sql,
      );
    if (!group) return sql;
    const [, column, table] = group;
    if (!indexes.has(`${table} (${column})`)) return sql;
    // min skips NULL. Count that group against the same page before seeking past each run.
    return `WITH RECURSIVE dohc_blank(value) AS (
      SELECT NULL FROM ${table} WHERE ${column} IS NULL LIMIT 1
    ), dohc_groups(v) AS (
      SELECT min(${column}) FROM ${table}
      UNION ALL
      SELECT (SELECT min(${column}) FROM ${table} WHERE ${column} > dohc_groups.v)
      FROM dohc_groups WHERE v IS NOT NULL LIMIT ?1 - EXISTS(SELECT value FROM dohc_blank)
    )
    SELECT value FROM dohc_blank
    UNION ALL SELECT v AS value FROM dohc_groups WHERE v IS NOT NULL
    ORDER BY value ASC NULLS FIRST`;
  }
  if (params.length === 2 && indexes?.size) {
    const [after, limit] = params;
    if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 2) return sql;
    const page = /^(SELECT ("\w+"),"_record_version",("\w+")(?:,"\w+")* FROM )("\w+") WHERE /.exec(
      sql,
    );
    if (!page) return sql;
    const [prefix, select, id, column, table] = page;
    if (!indexes.has(`${table} (${column},${id})`)) return sql;
    const direction = sql.endsWith(" asc LIMIT ?") ? "asc" : "desc";
    const sort = ` ORDER BY ${column} ${direction} NULLS FIRST,${id} ${direction}`;
    if (generatedBoardRead && request.readOnly && limit === 51 && sql[prefix.length] === '"') {
      const group = /^"\w+"/.exec(sql.slice(prefix.length))?.[0];
      if (
        !group ||
        group === column ||
        // SQLite can resolve even quoted TRUE/FALSE as literals in a compound query.
        /"(?:true|false)"/i.test(select) ||
        sql !== `${prefix}${group} IS ?${sort} LIMIT ?` ||
        !indexes.has(`${table} (${group},${id})`)
      )
        return sql;
      // Only try 512 sort-index lookups when the group has at least four times
      // that many rows. The 51st match proves the next card fits in the prefix.
      // Materialize only the decision, even when keys or projected fields are wide.
      const match = `${group} IS ?1`;
      // Testing the result of IS keeps its affinity and NULL semantics while letting
      // SQLite walk the sort index. Only one branch runs, under the original limit.
      return `WITH dohc_plan(dohc_sorted) AS MATERIALIZED (
        SELECT CASE WHEN EXISTS (SELECT 1 FROM ${table} WHERE ${match} LIMIT 1 OFFSET 2047)
        THEN EXISTS (SELECT 1 FROM (SELECT ${group} FROM ${table}${sort} LIMIT 512)
                     WHERE ${match} LIMIT 1 OFFSET 50) ELSE 0 END
      )
      SELECT * FROM (${prefix}(${match})=1${sort}
        LIMIT CASE WHEN (SELECT dohc_sorted FROM dohc_plan) THEN ?2 ELSE 0 END)
      UNION ALL
      ${select}dohc_plan CROSS JOIN ${table} WHERE NOT dohc_sorted AND ${match}${sort} LIMIT ?2`;
    }
    if (typeof after === "string" ? !after : !Number.isSafeInteger(after)) return sql;
    const remaining = `${column} IS NULL AND ${id}${direction === "asc" ? ">" : "<"}?`;
    const present = `${column} IS NOT NULL`;
    const order = `${sort} LIMIT ?`;
    if (sql !== `${prefix}(${present} OR (${remaining}))${order}`) return sql;
    // SQLite can seek both disjoint ranges and merge them under one page limit.
    return `${prefix}${remaining} UNION ALL ${prefix}${present}${order}`;
  }
  if (params.length < 4) return sql;
  const page =
    /^SELECT ("\w+"),"_record_version"(?:,"\w+")* FROM "\w+" WHERE ("\w+" = \? AND )?(?=\(("\w+")([<>]))/.exec(
      sql,
    );
  if (!page) return sql;
  const [prefix, id, owner, column, op] = page;
  const offset = owner ? 1 : 0;
  if (
    params[offset] === null ||
    params[offset] !== params[offset + 1] ||
    params[offset + 2] === null
  )
    return sql;
  const cursor = `(${column}${op}? OR (${column} = ? AND ${id}${op}?))`;
  if (!sql.startsWith(cursor, prefix.length)) return sql;
  const direction = op === ">" ? "asc" : "desc";
  const order = ` ORDER BY ${column} ${direction} NULLS FIRST,${id} ${direction} LIMIT ?`;
  const rest = sql.slice(prefix.length + cursor.length);
  if (rest !== order && !(rest.startsWith(" AND ") && rest.endsWith(order))) return sql;
  // Leave the duplicate slot unused. Search refers to later parameters by number.
  return `${prefix}(${column},${id})${op}${owner ? "(?2,?4)" : "(?1,?3)"}${rest}`;
}

export function sqlTokens(
  sql: string,
): Array<{ value: string; quoted: boolean; literal: boolean }> {
  const tokens: Array<{ value: string; quoted: boolean; literal: boolean }> = [];
  // Like SQLite, a -- comment ends only at a line feed. A Tcl-style $name(...) parameter is not modelled;
  // schema text cannot hold one, since CREATE TABLE refuses parameters.
  // SQLite accepts non-ASCII characters in identifiers, but skips a BOM at a token boundary.
  const pattern =
    /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|(?!\uFEFF)[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_$\u0080-\uFFFF]*|[^\s]/g;
  for (const match of sql.matchAll(pattern)) {
    const raw = match[0];
    if (raw.startsWith("--") || raw.startsWith("/*")) continue;
    const quote = raw[0],
      quoted = "'\"`[".includes(quote);
    const value = quoted ? raw.slice(1, -1).replaceAll(quote + quote, quote) : raw;
    tokens.push({ value: value.toLowerCase(), quoted, literal: quote === "'" });
  }
  return tokens;
}
/**
 * Whether SQLite would prepare a statement from `sql`. Node's binding passes the text up to its first NUL, and
 * SQLite's tokenizer skips whitespace, the UTF-8 byte order mark, comments, and semicolons. Node 24.16's
 * `node:sqlite` can crash the process after preparing text with no statement, so a caller refuses such text
 * before `prepare`. This also skips a vertical tab, which SQLite skips only after other whitespace, so it can
 * refuse text SQLite would reject anyway, but never pass text with no statement.
 */
export function hasStatement(sql: string): boolean {
  const end = sql.indexOf("\0"),
    text = end < 0 ? sql : sql.slice(0, end);
  for (let index = 0; index < text.length;) {
    if (" \t\n\v\f\r;\uFEFF".includes(text[index])) index++;
    else if (text.startsWith("--", index)) {
      const close = text.indexOf("\n", index);
      if (close < 0) return false;
      index = close + 1;
    } else if (text.startsWith("/*", index)) {
      const close = text.indexOf("*/", index + 2);
      if (close < 0) return false;
      index = close + 2;
    } else return true;
  }
  return false;
}
export function insertsImplicitRowid(sql: string, capturedTables: ReadonlySet<string>): boolean {
  // SQLite's authorizer reports INSERT at table granularity, without its column list.
  if (!/\b(?:insert|replace)\b/i.test(sql)) return false;
  const tokens = sqlTokens(sql);
  const keyword = (index: number, value: string) =>
    tokens[index]?.value === value && !tokens[index].quoted;
  for (let index = 0; index < tokens.length; index++) {
    if (!keyword(index, "insert") && !keyword(index, "replace")) continue;
    let next = index + 1;
    if (keyword(next, "or")) next += 2;
    if (keyword(next, "into")) next++;
    let table = tokens[next++]?.value;
    if (tokens[next]?.value === ".") {
      next++;
      table = tokens[next++]?.value;
    }
    if (!table || capturedTables.has(table)) continue;
    if (keyword(next, "as")) next += 2;
    if (tokens[next++]?.value !== "(") continue;
    while (next < tokens.length && tokens[next].value !== ")") {
      if (["rowid", "oid", "_rowid_"].includes(tokens[next].value)) return true;
      next++;
    }
  }
  return false;
}

export function isRowidAlias(
  db: DatabaseSync,
  table: string,
  primary: ReadonlyArray<Record<string, unknown>>,
) {
  return (
    primary.length === 1 &&
    String(primary[0]!.type).toUpperCase() === "INTEGER" &&
    !db
      .prepare(`PRAGMA index_list("${table}")`)
      .all()
      .some((index) => index.origin === "pk")
  );
}

// Only these columns can be updated without replacing a record. SQLite can
// delete a conflicting row for UPDATE OR REPLACE without authorizing a DELETE.
function recordPreservingColumns(
  db: DatabaseSync,
  columnsByTable: ReadonlyMap<string, ReadonlySet<string>>,
  primaryKeys: ReadonlyMap<string, string>,
): Map<string, Set<string>> {
  const allowed = new Map<string, Set<string>>();
  const passive = (action: unknown) => action === "NO ACTION" || action === "RESTRICT";
  try {
    for (const [table, names] of columnsByTable) {
      // A parent update can write another table via a foreign key action.
      if (
        db
          .prepare(`PRAGMA foreign_key_list("${table}")`)
          .all()
          .some((key) => !passive(key.on_update) || !passive(key.on_delete))
      )
        return new Map();
      const primary = primaryKeys.get(table);
      if (!primary) continue;
      const safe = new Set(names);
      safe.delete(primary);
      for (const index of db.prepare(`PRAGMA index_list("${table}")`).all()) {
        if (index.unique === 0 || index.origin === "pk") continue;
        // Partial indexes, expressions and generated columns have unknown dependencies.
        if (index.unique !== 1 || index.partial !== 0 || typeof index.name !== "string") {
          safe.clear();
          break;
        }
        const columns = db
          .prepare(`PRAGMA index_xinfo(${quote(index.name)})`)
          .all()
          .filter((column) => column.key === 1);
        if (
          !columns.length ||
          columns.some((column) => typeof column.name !== "string" || !names.has(column.name))
        ) {
          safe.clear();
          break;
        }
        for (const column of columns) safe.delete(String(column.name));
      }
      allowed.set(table.toLowerCase(), safe);
    }
  } catch {
    // Failure to inspect metadata withholds the witness without rejecting the operation.
    allowed.clear();
  }
  return allowed;
}

interface AuthorizerState {
  writable: boolean;
  sessionIntrospection: boolean;
  updateOnly: boolean;
}
export function authorize(
  db: DatabaseSync,
  request: { tables: string[]; readOnly?: boolean },
  {
    initializing = false,
    persistentConnection = false,
    schemaTables: inventory = request.tables,
  }: AuthorizationOptions = {},
): AuthorizerState {
  const tables = new Set(request.tables.map((name) => name.toLowerCase()));
  const realTables = new Set(inventory.map((name) => name.toLowerCase()));
  const functions = new Set(tableFunctions.filter((name) => !realTables.has(name)));
  const schemaTables = new Set(["sqlite_master", "sqlite_schema"]);
  const admittedIndexes = new Set<string>();
  const state: AuthorizerState = {
    writable: initializing || request.readOnly === false,
    sessionIntrospection: false,
    updateOnly: persistentConnection && request.readOnly === false && updateColumns.has(db),
  };
  const deny = (reason: string) => {
    denials.set(db, reason);
    return constants.SQLITE_DENY;
  };
  const outside = (table: string, verb: string) =>
    !table || /^(sqlite|dohc)_/.test(table)
      ? deny(notAllowed)
      : deny(
          `App operation can't ${verb} ${table}: it isn't one of the tables this operation can use.`,
        );
  db.setAuthorizer((action, first, second, database) => {
    if (database !== null && database !== "main") return deny(notAllowed);
    const table = first?.toLowerCase() ?? "";
    if (action === constants.SQLITE_SELECT || action === constants.SQLITE_RECURSIVE)
      return constants.SQLITE_OK;
    if (action === constants.SQLITE_FUNCTION) {
      const name = (second ?? "").toLowerCase();
      return unsafeFunctions.has(name) || (persistentConnection && connectionCounters.has(name))
        ? deny(`App operations can't call ${name}().`)
        : constants.SQLITE_OK;
    }
    // SQLite's session extension reads table metadata while an admitted statement runs.
    if (
      state.sessionIntrospection &&
      action === constants.SQLITE_PRAGMA &&
      first === "table_xinfo" &&
      tables.has((second ?? "").toLowerCase())
    )
      return constants.SQLITE_OK;
    if (action === constants.SQLITE_READ) {
      if (
        persistentConnection &&
        second?.toUpperCase() === "ROWID" &&
        !persistentRowidTables.get(db)?.has(table)
      )
        return deny(implicitRowid);
      return tables.has(table) || functions.has(table) || (initializing && schemaTables.has(table))
        ? constants.SQLITE_OK
        : outside(table, "read");
    }
    if (
      action === constants.SQLITE_INSERT ||
      action === constants.SQLITE_UPDATE ||
      action === constants.SQLITE_DELETE
    ) {
      // Monotonic for the entire operation, including triggers, reused
      // statements and statements whose errors the guest catches.
      state.updateOnly &&=
        action === constants.SQLITE_UPDATE &&
        second !== null &&
        !/^(rowid|oid|_rowid_)$/i.test(second) &&
        updateColumns.get(db)?.get(table)?.has(second) === true;
      if (
        persistentConnection &&
        action === constants.SQLITE_UPDATE &&
        second?.toUpperCase() === "ROWID" &&
        !persistentRowidTables.get(db)?.has(table)
      )
        return deny(implicitRowid);
      if (state.writable && (tables.has(table) || (initializing && schemaTables.has(table))))
        return constants.SQLITE_OK;
      return tables.has(table)
        ? deny(`Only ctx.db.execute in an operation that writes can change ${table}.`)
        : outside(table, "change");
    }
    if (initializing) {
      if (action === constants.SQLITE_CREATE_TABLE)
        return tables.has(table) ? constants.SQLITE_OK : constants.SQLITE_DENY;
      if (action === constants.SQLITE_CREATE_INDEX && tables.has((second ?? "").toLowerCase())) {
        admittedIndexes.add(table);
        return constants.SQLITE_OK;
      }
      if (action === constants.SQLITE_REINDEX)
        return admittedIndexes.has(table) ? constants.SQLITE_OK : constants.SQLITE_DENY;
      if (action === constants.SQLITE_CREATE_TRIGGER)
        return tables.has((second ?? "").toLowerCase())
          ? constants.SQLITE_OK
          : constants.SQLITE_DENY;
    }
    return deny(notAllowed);
  });
  return state;
}

function calendarDate(ms: number, timeZone: string): string | undefined {
  try {
    const format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    if (/^[+-]/.test(format.resolvedOptions().timeZone)) return undefined;
    const part = Object.fromEntries(
      format.formatToParts(ms).map(({ type, value }) => [type, value]),
    );
    return `${part.year}-${part.month}-${part.day}`;
  } catch {
    return undefined;
  }
}

const MiB = 1024 * 1024,
  WASM_PAGE_BYTES = 64 * 1024,
  MAX_SQL_PARAMETERS = 128,
  SQLITE_NOMEM = 7,
  SQLITE_CONSTRAINT_DATATYPE = 3091;
type CallbackResult = QuickJSHandle | { error: QuickJSHandle };
type HostFnName = "query" | "execute" | "refuse" | "attach" | "localDate" | "sha256" | "search";
type CallDispatch = Record<HostFnName, (...args: QuickJSHandle[]) => CallbackResult> & {
  shouldInterrupt(): boolean;
};
type QuickJSInstance = Awaited<ReturnType<typeof createQuickJSInstance>>;

/** UTF-8, but a lone surrogate keeps its own three bytes, so two different texts never have the same bytes. */
function utf8(text: string): Buffer {
  const bytes = Buffer.from(text);
  if (text.isWellFormed()) return bytes;
  // Buffer writes a lone surrogate as U+FFFD, which is also three bytes.
  for (let index = 0, at = 0; index < text.length; index++) {
    const code = text.codePointAt(index)!;
    if (code > 0xffff) index++;
    else if (code >= 0xd800 && code <= 0xdfff) {
      bytes[at] = 0xed;
      bytes[at + 1] = 0x80 | ((code >> 6) & 63);
      bytes[at + 2] = 0x80 | (code & 63);
    }
    at += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

const MAX_SOURCE_SNAP_DELTA = 2 * MiB;
const MIN_COMPACT_GAP_BYTES = 64 * 1024;
const COMPACT_BLOCK_WORDS = 1024; // 4 KiB
const EMPTY_SNAPSHOT_BYTES = new Uint8Array(0);
const WASM_INITIAL_PAGES = 256; // QuickJS Wasm module minimum (16 MiB)

interface CompactSnapshot {
  readonly before: Uint8Array;
  readonly afterOffset: number;
  readonly after: Uint8Array;
  readonly end: number;
}
const BOOTSTRAP = `(() => {
  const parse = JSON.parse, stringify = JSON.stringify, freeze = Object.freeze, keys = Object.keys, hasOwn = Object.hasOwn, finite = Number.isFinite, isArray = Array.isArray, JsError = Error;
  const q = globalThis.__query, e = globalThis.__execute, refuse = globalThis.__refuse, attach = globalThis.__attach, localDate = globalThis.__localDate, hash = globalThis.__sha256, s = globalThis.__search;
  delete globalThis.__query; delete globalThis.__execute; delete globalThis.__refuse; delete globalThis.__attach; delete globalThis.__localDate; delete globalThis.__sha256; delete globalThis.__search;
  const deepFreeze = value => { if (value && typeof value === 'object') { const names = keys(value); for (let i = 0; i < names.length; i++) deepFreeze(value[names[i]]); freeze(value); } return value; };
  const scalar = value => value === null || typeof value === 'string' || (typeof value === 'number' && finite(value));
  const bind = params => { if (!isArray(params)) return 'null'; const bound = []; for (let i = 0; i < params.length; i++) { const value = params[i]; bound[i] = value === undefined ? null : scalar(value) ? value : {}; } return stringify(bound); };
  const db = freeze({ query: (sql, params = []) => parse(q(sql, bind(params))), execute: (sql, params = []) => parse(e(sql, bind(params))) }), files = freeze({ attach: id => deepFreeze(parse(attach(id))) }), localDateFn = zone => localDate(zone), sha256 = text => { hash(); return hash(typeof text === 'string' ? stringify(text) : null); };
  const search = freeze({ fts: (table, query, options) => parse(s(stringify(['fts', table, query, options]))), vector: (table, column, vector, options) => parse(s(stringify(['vector', table, column, vector, options]))), hybrid: (table, options) => parse(s(stringify(['hybrid', table, options]))) });
  let currentCtx, currentInput;
  // Captured before any app code runs. A thrown value is read only as a string or through a genuine Error's own
  // data properties, so none of the app's getters, Proxy traps, or conversions run.
  const ownProperty = Object.getOwnPropertyDescriptor, prototypeOf = Object.getPrototypeOf, isError = Error.isError;
  const slice = Function.prototype.call.bind(String.prototype.slice);
  const types = [Error, TypeError, RangeError, ReferenceError, SyntaxError, EvalError, URIError, AggregateError, InternalError].map(type => [type.prototype, type.name]);
  const text = (error, key) => { const property = ownProperty(error, key); return property === undefined ? '' : hasOwn(property, 'value') && typeof property.value === 'string' ? slice(property.value, 0, ${DIAGNOSTIC_CHARS}) : undefined; };
  const describe = error => {
    if (typeof error === 'string') return stringify(slice(error, 0, ${DIAGNOSTIC_CHARS}));
    if (!isError(error)) return;
    let name = text(error, 'name'); const message = text(error, 'message'), prototype = prototypeOf(error);
    if (name === undefined || message === undefined) return;
    for (let i = 0; !name && i < types.length; i++) if (prototype === types[i][0]) name = types[i][1];
    return stringify(slice((name || 'Error') + (message && ': ' + message), 0, ${DIAGNOSTIC_CHARS}));
  };
  globalThis.__guestHooks = [
    (callerJson, inputJson, nowMs, requestId, secret) => { currentInput = deepFreeze(parse(inputJson)); currentCtx = freeze({ caller: deepFreeze(parse(callerJson)), db, refuse, files, localDate: localDateFn, sha256, search, nowMs, requestId, secret }); },
    operation => {
      const ctx = currentCtx, input = currentInput, operations = globalThis.operations; currentCtx = undefined; currentInput = undefined;
      if (!operations || !hasOwn(operations, operation) || typeof operations[operation] !== 'function') throw JsError('Unknown app operation.');
      const result = operations[operation](ctx, input); if (result && typeof result.then === 'function') throw JsError('App operations must be synchronous.');
      const output = stringify(result); if (typeof output !== 'string') throw JsError('App operation must return JSON.'); return output;
    },
    describe,
  ];
})();`;

function captureSnapshot(raw: Uint8Array, maxBytes = raw.byteLength): CompactSnapshot | undefined {
  const words = new Uint32Array(raw.buffer, raw.byteOffset, raw.byteLength >>> 2);
  let endWord = words.length;
  while (endWord > 0 && words[endWord - 1] === 0) endWord -= 1;
  const end = endWord << 2;
  if (end > maxBytes) return undefined;
  // Detect the largest 4 KiB-aligned zero run inside this specific snapshot (e.g., unused C stack)
  // so restores write zeros directly without keeping or reading megabytes of zero bytes.
  let bestStart = 0,
    bestEnd = 0,
    runStart = -1;
  for (let block = 0; block + COMPACT_BLOCK_WORDS <= endWord; block += COMPACT_BLOCK_WORDS) {
    let allZero = true;
    const limit = block + COMPACT_BLOCK_WORDS;
    for (let index = block; index < limit; index += 1) {
      if (words[index] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) {
      if (runStart < 0) runStart = block;
    } else if (runStart >= 0) {
      if (block - runStart > bestEnd - bestStart) {
        bestStart = runStart;
        bestEnd = block;
      }
      runStart = -1;
    }
  }
  if (runStart >= 0) {
    const runEnd = Math.floor(endWord / COMPACT_BLOCK_WORDS) * COMPACT_BLOCK_WORDS;
    if (runEnd - runStart > bestEnd - bestStart) {
      bestStart = runStart;
      bestEnd = runEnd;
    }
  }
  const gapStart = bestStart << 2,
    gapEnd = bestEnd << 2;
  if (gapEnd - gapStart >= MIN_COMPACT_GAP_BYTES) {
    return {
      before: raw.slice(0, gapStart),
      afterOffset: gapEnd,
      after: raw.slice(gapEnd, end),
      end,
    };
  }
  return {
    before: raw.slice(0, end),
    afterOffset: end,
    after: EMPTY_SNAPSHOT_BYTES,
    end,
  };
}
// The module's only mutable Wasm global is __stack_pointer, restored by every normal C return;
// traps and abnormal unwinds discard the instance via finally.
function restoreSnapshot(instance: QuickJSInstance, snap: CompactSnapshot): void {
  const { raw } = instance;
  raw.set(snap.before, 0);
  if (snap.afterOffset > snap.before.length) raw.fill(0, snap.before.length, snap.afterOffset);
  if (snap.after.length) raw.set(snap.after, snap.afterOffset);
  raw.fill(0, snap.end);
  instance.state.exhausted = false;
}

/**
 * A QuickJS instance with bounded linear memory. One-shot evaluations use a fresh instance;
 * persistent workers start at the module's 16 MiB minimum, grow on demand up to `memoryBytes`,
 * and restore every byte of linear memory bit-for-bit from a clean pre-operation snapshot before
 * every operation so no operation reads memory or state left by an earlier one.
 * QuickJS's own memory limit cannot count allocations in this build, so the memory's maximum size is the limit.
 */
async function createQuickJSInstance(memoryBytes: number, cacheable: boolean) {
  const pages = memoryBytes / WASM_PAGE_BYTES,
    initialPages = Math.min(WASM_INITIAL_PAGES, pages),
    wasmMemory = new WebAssembly.Memory({ initial: initialPages, maximum: pages });
  // Emscripten's geometric resize helper asks for +5%..+20% over the current size, which can
  // overshoot `pages` even when the requested size fits. Clamp growth to the remaining room.
  const nativeGrow = wasmMemory.grow.bind(wasmMemory);
  wasmMemory.grow = (delta: number) => {
    const currentPages = wasmMemory.buffer.byteLength >>> 16;
    const room = pages - currentPages;
    if (!Number.isSafeInteger(delta) || delta < 0 || room < 0) return nativeGrow(delta);
    return nativeGrow(Math.min(delta, room));
  };
  const views = {
    raw: new Uint8Array(wasmMemory.buffer),
    randomState: undefined as DataView | undefined,
  };
  let randomStateOffset: number | undefined;
  const refreshMemoryViews = () => {
    views.raw = new Uint8Array(wasmMemory.buffer);
    if (randomStateOffset !== undefined)
      views.randomState = new DataView(wasmMemory.buffer, randomStateOffset, 8);
  };
  const code = await compiledQuickJS();
  let booted = false,
    allocator: Allocator | undefined;
  const state = {
    exhausted: false,
    clockCalls: 0,
    tainted: false,
    activeCall: undefined as CallDispatch | undefined,
  };
  const emscriptenModule = {
    // Fixed program name avoids writing host argv[1] paths into guest linear memory.
    thisProgram: "./guest",
    onAbort: () => (state.tainted = true),
    onExit: () => (state.tainted = true),
    // Grow on demand only up to `memoryBytes`, refreshing host views after any growth and
    // recording every refusal so guest OOMs report the memory limit consistently.
    instantiateWasm(
      imports: WebAssembly.Imports,
      onSuccess: (instance: WebAssembly.Instance) => void,
    ) {
      const glue = imports.a as Record<string, unknown>,
        names = Object.keys(glue).filter((name) => typeof glue[name] === "function");
      const find = (re: RegExp, count: number, label: string) => {
        const found = names.filter((name) => re.test(String(glue[name])));
        if (found.length !== count) throw new Error(`QuickJS's ${label} changed.`);
        return found;
      };
      const resizeName = find(/\.grow\(/, 1, "memory resize import")[0],
        origResize = glue[resizeName] as (requestedSize: number) => boolean;
      glue[resizeName] = (requestedSize: number) => {
        const target = requestedSize >>> 0;
        if (target > memoryBytes) {
          state.exhausted = true;
          return false;
        }
        const grown = origResize(target);
        refreshMemoryViews();
        if (!grown || wasmMemory.buffer.byteLength < target) {
          state.exhausted = true;
          return false;
        }
        return true;
      };
      for (const name of find(/Date\.now\(\)|new Date/, 3, "clock imports")) {
        const fn = glue[name] as (...args: unknown[]) => unknown;
        glue[name] = (...args: unknown[]) => ((state.clockCalls += 1), fn(...args));
      }
      const freeRefName = find(/freeHostRef/, 1, "host-ref import")[0],
        origFreeHostRef = glue[freeRefName] as (...args: unknown[]) => unknown;
      glue[freeRefName] = (...args: unknown[]) => (
        booted && (state.tainted = true),
        origFreeHostRef(...args)
      );
      return WebAssembly.instantiate(code, imports).then((instance) => {
        onSuccess(instance);
        return instance.exports;
      });
    },
    postRun: [(loaded: Allocator) => (allocator = loaded)],
  };
  const module = await newQuickJSWASMModuleFromVariant(
    newVariant(RELEASE_SYNC, { wasmMemory, emscriptenModule }),
  );
  const heap = allocator;
  if (!heap) throw new Error("QuickJS did not start.");
  const runtime = module.newRuntime();
  runtime.removeModuleLoader();
  const vm = runtime.newContext();
  const memoryLimit = `App operation needed more than its ${memoryBytes / MiB} MiB memory limit, so it stopped.`;
  // Prime cached static handles and the pre-allocated memory-limit error before capturing the snapshot.
  void [vm.undefined, vm.null, vm.true, vm.false, vm.global];
  const limitError: JSValue = new StaticLifetime(
    vm.newError(memoryLimit).value as JSValuePointer,
    runtime,
  );
  runtime.setInterruptHandler(() => Boolean(state.activeCall?.shouldInterrupt()));
  for (const name of [
    "query",
    "execute",
    "refuse",
    "attach",
    "localDate",
    "sha256",
    "search",
  ] as const) {
    vm.newFunction(name, (...args) => state.activeCall![name](...args)).consume((handle) =>
      vm.setProp(vm.global, `__${name}`, handle),
    );
  }
  const boot = vm.evalCode(BOOTSTRAP);
  if (boot.error) {
    boot.error.dispose();
    throw new Error("App operation context could not be initialized.");
  }
  boot.value.dispose();
  const hooks = vm
    .getProp(vm.global, "__guestHooks")
    .consume((a) => [vm.getProp(a, 0), vm.getProp(a, 1), vm.getProp(a, 2)] as const);
  vm.evalCode("delete globalThis.__guestHooks;").dispose();
  refreshMemoryViews();
  if (cacheable) {
    const located = locateRandomState(vm, views.raw);
    randomStateOffset = located.offset;
    views.randomState = located.view;
  }
  booted = true;
  return {
    memoryBytes,
    memoryLimit,
    runtime,
    vm,
    get raw() {
      return views.raw;
    },
    get randomState() {
      return views.randomState;
    },
    limitError,
    hooks,
    state,
    // The FFI copies a host string into the guest without checking its allocations: first as UTF-8, then as a
    // guest string of up to twice its length. One free block of three times its size holds both.
    room(text: string): boolean {
      const pointer = heap._malloc(3 * Buffer.byteLength(text) + 4096);
      if (pointer) heap._free(pointer);
      return pointer !== 0;
    },
    bootSnap: cacheable ? captureSnapshot(views.raw) : undefined,
    sourceSnap: undefined as
      | { source: string; stackBytes: number; snap: CompactSnapshot | undefined }
      | undefined,
    // The snapshot restoreIdleQuickJS restored after the last reply. Only run() reads it, and clears it
    // before any QuickJS entry, so a set marker means nothing has run in the instance since that restore.
    cleanFor: undefined as CompactSnapshot | undefined,
  };
}

// Persistent workers keep at most one live Wasm instance to stay within their peak-RSS cap.
let cached: QuickJSInstance | undefined;
async function acquireQuickJS(memoryBytes: number, persistent: boolean): Promise<QuickJSInstance> {
  if (!persistent) return createQuickJSInstance(memoryBytes, false);
  if (cached?.memoryBytes === memoryBytes) return cached;
  cached = undefined;
  return (cached = await createQuickJSInstance(memoryBytes, true));
}
function evictQuickJS(instance: QuickJSInstance): void {
  instance.state.tainted = true;
  if (cached === instance) cached = undefined;
}
/** Restores the idle instance after a reply, so the next operation starts without waiting for it. */
export function restoreIdleQuickJS(): void {
  const instance = cached,
    snap = instance?.sourceSnap?.snap ?? instance?.bootSnap;
  if (!instance || !snap || instance.state.tainted || instance.cleanFor === snap) return;
  restoreSnapshot(instance, snap);
  instance.cleanFor = snap;
}
const knows = (instance: QuickJSInstance, request: GuestRequest) =>
  instance.sourceSnap?.source === request.source &&
  instance.sourceSnap.stackBytes === request.limits.stackBytes;

interface Evaluated {
  resultJson: string;
  attachedFileIds: string[];
  metrics: OperationMetrics;
  updateOnly: boolean;
  /** Whether a STRICT table refused a value's type. The caller must then check indexes before saving. */
  typeRefused: boolean;
}

// The trusted caller owns the transaction and clears authorization before host metadata writes.
export async function evaluate(
  db: DatabaseSync,
  request: GuestRequest,
  options: GuestOptions = {},
): Promise<Evaluated> {
  if (options.persistentConnection && !persistentRowidTables.has(db)) {
    db.setAuthorizer(null);
    const tables = new Set<string>();
    const primaryKeys = new Map<string, string>();
    const columnsByTable = new Map<string, Set<string>>();
    for (const table of options.schemaTables ?? request.tables) {
      const columns = db.prepare(`PRAGMA table_info("${table}")`).all();
      columnsByTable.set(table, new Set(columns.map((column) => String(column.name))));
      const primary = columns.filter((column) => Number(column.pk) > 0);
      if (isRowidAlias(db, table, primary)) tables.add(table.toLowerCase());
      if (primary.length === 1) primaryKeys.set(table, String(primary[0].name));
    }
    // Migrations open a new connection. Match the whole CREATE INDEX from generateDatasetSchema
    // so a partial or differently ordered index never triggers two scans.
    const indexes = new Set<string>();
    const groupTables = new Map<string, Set<string> | undefined>();
    const rows = db
      .prepare(
        "SELECT name,sql FROM main.sqlite_schema WHERE type='table' OR (type='index' AND name GLOB 'idx_*') ORDER BY rowid",
      )
      .all();
    for (const { name, sql } of rows) {
      const tableName = String(name),
        primary = primaryKeys.get(tableName);
      if (primary && !/^dohc_/i.test(tableName)) {
        groupTables.set(tableName, plainGroupColumns(String(sql), tableName, primary));
        continue;
      }
      const index = /^CREATE INDEX "idx_[0-9a-f]{32}" ON "(\w+)" \("(\w+)","(\w+)"\)$/.exec(
        String(sql),
      );
      if (!index) continue;
      const [, table, column, id] = index;
      if (primaryKeys.get(table) === id) {
        indexes.add(`"${table}" ("${column}","${id}")`);
        if (groupTables.get(table)?.has(column)) indexes.add(`"${table}" ("${column}")`);
      }
    }
    persistentPageIndexes.set(db, indexes);
    persistentRowidTables.set(db, tables);
    updateColumns.set(db, recordPreservingColumns(db, columnsByTable, primaryKeys));
  }
  const authState = authorize(db, request, options),
    persistent = Boolean(options.persistentConnection);
  let instance = await acquireQuickJS(request.limits.memoryBytes, persistent);
  // An instance that dropped its boot snapshot can only start from its source's snapshot.
  if (persistent && !instance.bootSnap && !knows(instance, request)) {
    evictQuickJS(instance);
    instance = await acquireQuickJS(request.limits.memoryBytes, true);
  }
  return run(instance, db, request, options, authState);
}

function run(
  instance: QuickJSInstance,
  db: DatabaseSync,
  request: GuestRequest,
  options: GuestOptions,
  authState: AuthorizerState,
): Evaluated {
  const { runtime, vm, limitError, room, memoryLimit, hooks, state } = instance,
    [initContext, runOperation, describe] = hooks,
    persistent = Boolean(options.persistentConnection),
    pageIndexes = persistent ? persistentPageIndexes.get(db) : undefined,
    knownSource = persistent && knows(instance, request),
    sourceSnap = knownSource ? instance.sourceSnap!.snap : undefined;
  const snap = sourceSnap ?? instance.bootSnap,
    clean = instance.cleanFor === snap;
  instance.cleanFor = undefined;
  if (snap && !clean) restoreSnapshot(instance, snap);
  if (instance.randomState) reseedRandomState(instance.randomState);
  runtime.setMaxStackSize(request.limits.stackBytes);
  let deadline = performance.now() + request.limits.evaluationMs;
  let interrupted = false;
  let cleanExit = false;
  // A guest exception after the memory filled is the memory limit, unless the deadline stopped the guest.
  const guestFailure = (message: string) =>
    new Error(
      interrupted
        ? `App operation took longer than its ${request.limits.evaluationMs / 1000}-second time limit, so it stopped.`
        : state.exhausted
          ? memoryLimit
          : message,
    );
  const failGuest = (message: string) => ((cleanExit = true), guestFailure(message));
  // The caller's error is chosen first: describing a thrown value can fill the memory or reach the deadline.
  const failThrown = (thrownValue: QuickJSHandle, message: string) => {
    const error = failGuest(message);
    let diagnostic: unknown;
    try {
      if (!interrupted && !state.exhausted) {
        const described = vm.callFunction(describe, vm.undefined, thrownValue);
        // JSON keeps a NUL in the message, which QuickJS's string copy would stop at.
        if (!described.error && vm.typeof(described.value) === "string")
          diagnostic = JSON.parse(vm.getString(described.value));
      }
    } catch {
      // A failed QuickJS assertion ends the instance. The operation has already failed.
      cleanExit = false;
    }
    return withDiagnostic(error, diagnostic);
  };
  let statements = 0;
  let rowsRead = 0;
  let typeRefused = false;
  let refusal: AppOperationRefusal | undefined;
  const attachedFileIds = new Set<string>();
  // A copy that does not fit, or that QuickJS could not finish, answers with the limit error instead.
  const copy = (text: string): QuickJSHandle | undefined => {
    if (!room(text)) return undefined;
    const value = vm.newString(text);
    if (value.value === 0) return undefined;
    if (vm.typeof(value) === "string") return value;
    value.dispose();
    return undefined;
  };
  const reply = (text: string) => copy(text) ?? { error: limitError };
  // The error object comes first: making it can grow QuickJS's shape table by more than the message needs.
  const fail = (message: string) => {
    const error = vm.newError();
    if (error.value === 0) return { error: limitError };
    const text = vm.typeof(error) === "object" ? copy(message) : undefined;
    if (!text) {
      error.dispose();
      return { error: limitError };
    }
    vm.setProp(error, "message", text);
    text.dispose();
    return { error };
  };
  const thrown: { error: QuickJSHandle; cause: AppOperationRefusal | AppBackendLimitError }[] = [];
  const refuseUnlessCaught = (cause: AppOperationRefusal | AppBackendLimitError) => {
    const failed = fail(cause.message);
    if (failed.error !== limitError) thrown.push({ error: failed.error.dup(), cause });
    return failed;
  };
  // QuickJS checks for an interrupt too rarely to stop a loop of slow host calls, so each one checks the deadline.
  const beforeDeadline = () => {
    if (performance.now() >= deadline) {
      interrupted = true;
      throw guestFailure("App database operation limit exceeded.");
    }
  };
  // Each SQL statement and search counts toward the statement limit and must start before the deadline.
  const startStatement = () => {
    if (++statements > request.limits.statements)
      throw new AppBackendLimitError(
        appBackendLimit(
          "Collection action",
          request.limits.statements,
          statements,
          "SQL statements",
        ),
      );
    beforeDeadline();
  };
  const callback = (write: boolean): CallDispatch["query"] => {
    // SQLite authorizes at prepare time. Each operation gets separate query and execute callbacks.
    let last: { sql: string; statement: StatementSync } | undefined;
    return (sqlValue, paramsValue) => {
      try {
        if (options.persistentConnection && !db.isTransaction)
          throw new Error("The app operation transaction ended.");
        startStatement();
        if (vm.typeof(sqlValue) !== "string" || vm.typeof(paramsValue) !== "string")
          throw new Error("Invalid database arguments.");
        let sql = boundedText(vm.getString(sqlValue), request.limits.sourceBytes, "SQL statement");
        if (last?.sql !== sql) {
          if (!hasStatement(sql)) throw new Error("SQL statement is empty.");
          if (
            options.persistentConnection &&
            write &&
            insertsImplicitRowid(sql, persistentRowidTables.get(db)!)
          )
            throw new AppBackendRuntimeError({ code: "sql_not_allowed", message: implicitRowid });
        }
        const paramsJson = boundedText(
          vm.getString(paramsValue),
          Math.max(request.limits.inputBytes, request.limits.queryBytes),
          "SQL parameters",
        );
        const params: unknown = JSON.parse(paramsJson);
        if (!Array.isArray(params)) throw new Error("SQL parameters must be scalar values.");
        if (params.length > MAX_SQL_PARAMETERS)
          throw new AppBackendLimitError(
            appBackendLimit("SQL statement", MAX_SQL_PARAMETERS, params.length, "parameters"),
          );
        const invalid = params.findIndex(
          (value) =>
            value !== null &&
            typeof value !== "string" &&
            (typeof value !== "number" || !Number.isFinite(value)),
        );
        if (invalid >= 0)
          throw new AppBackendRuntimeError({
            code: "invalid_input",
            message: `SQL parameter ${invalid + 1} must be text, a finite number, or null.`,
          });
        if (!write)
          sql = collectionPageSql(sql, params, request, pageIndexes, options.generatedBoardRead);
        const reuse = last?.sql === sql ? last : undefined;
        authState.writable = write && request.readOnly === false;
        authState.sessionIntrospection = false;
        let output: string;
        try {
          denials.delete(db);
          const statement = reuse?.statement ?? db.prepare(sql);
          if (write) {
            authState.sessionIntrospection = true;
            const result = statement.run(...params);
            output = JSON.stringify({ changes: Number(result.changes) });
          } else {
            const rowJsons: string[] = [];
            let bytes = 2;
            for (const row of statement.iterate(...params)) {
              rowsRead += 1;
              for (const key in row) {
                const value = row[key];
                if (typeof value === "bigint" || value instanceof Uint8Array)
                  throw new Error("Query results must contain JSON scalars.");
              }
              const rowJson = JSON.stringify(row);
              bytes += Buffer.byteLength(rowJson) + (rowJsons.length === 0 ? 0 : 1);
              if (rowJsons.length >= request.limits.queryRows)
                throw new AppBackendLimitError(
                  appBackendLimit(
                    "Query result",
                    request.limits.queryRows,
                    rowJsons.length + 1,
                    "rows",
                  ),
                );
              if (bytes > request.limits.queryBytes)
                throw new AppBackendLimitError(
                  appBackendLimit("Query result", request.limits.queryBytes, bytes, "bytes"),
                );
              rowJsons.push(rowJson);
            }
            output = `[${rowJsons.join(",")}]`;
          }
          last = reuse ?? { sql, statement };
        } finally {
          authState.writable = request.readOnly === false;
          authState.sessionIntrospection = false;
        }
        return reply(output);
      } catch (error) {
        last = undefined;
        return failed(error);
      }
    };
  };
  function failed(error: unknown): CallbackResult {
    if (error instanceof AppBackendRuntimeError) return refuseUnlessCaught(error.refusal);
    const sqlite =
      error &&
      typeof error === "object" &&
      (error as { code?: unknown }).code === "ERR_SQLITE_ERROR";
    if (sqlite && (error as { errcode?: unknown }).errcode === SQLITE_CONSTRAINT_DATATYPE)
      typeRefused = true;
    if (error instanceof AppBackendLimitError) return refuseUnlessCaught(error);
    if (sqlite && (error as { errcode?: unknown }).errcode === SQLITE_NOMEM) {
      return refuseUnlessCaught(
        new AppBackendLimitError(
          `SQL statement exceeded its ${SQLITE_HARD_HEAP_LIMIT_BYTES / MiB} MiB SQLite memory limit.`,
        ),
      );
    } else if (sqlite && denials.has(db))
      return refuseUnlessCaught({ code: "sql_not_allowed", message: denials.get(db)! });
    return fail(
      error instanceof Error ? error.message.slice(0, 1024) : "App database operation failed.",
    );
  }
  // One counted statement. Its result holds record IDs and scores, which the operation's own SQL can already read.
  const search: CallDispatch["search"] = (argsValue) => {
    try {
      if (!options.search || request.readOnly !== true)
        throw new AppBackendRuntimeError({
          code: "search_unavailable",
          message: options.search
            ? "ctx.search works only in operations that only read."
            : "ctx.search is unavailable here.",
        });
      startStatement();
      if (vm.typeof(argsValue) !== "string") throw new Error("Invalid search arguments.");
      // The bootstrap always sends an array that starts with the search's kind.
      const args = JSON.parse(
        boundedText(vm.getString(argsValue), request.limits.inputBytes, "Search arguments"),
      ) as unknown[];
      denials.delete(db);
      const hits = options.search(
        args,
        request.tables,
        // Building the index is the host's work, so it does not count against the operation's time.
        (ms) => (deadline += ms),
      );
      rowsRead += hits.length;
      const output = JSON.stringify(hits);
      const bytes = Buffer.byteLength(output);
      if (bytes > request.limits.queryBytes)
        throw new AppBackendLimitError(
          appBackendLimit("Query result", request.limits.queryBytes, bytes, "bytes"),
        );
      return reply(output);
    } catch (error) {
      return failed(error);
    }
  };
  // Restore is the cleanup: per-call handles are never disposed after a restore or failure,
  // because the next operation overwrites linear memory bit-for-bit from a clean snapshot.
  try {
    const refuse: CallDispatch["refuse"] = (code, message) => {
      if (vm.typeof(code) !== "string" || vm.typeof(message) !== "string")
        return fail("Invalid refusal.");
      const copiedCode = vm.getString(code),
        copiedMessage = vm.getString(message);
      if (!/^[a-z][a-z0-9_]{0,63}$/.test(copiedCode) || Buffer.byteLength(copiedMessage) > 1024)
        return fail("Invalid refusal.");
      refusal ??= { code: copiedCode, message: copiedMessage };
      return fail("App operation refused.");
    };
    const attach: CallDispatch["attach"] = (fileId) => {
      if (request.readOnly || vm.typeof(fileId) !== "string")
        return fail("File attachment is unavailable.");
      const id = vm.getString(fileId),
        file = request.files.find((file) => file.fileId === id);
      // One answer for every file left out, so a caller can't tell another's file from a missing one.
      if (!file)
        return refuseUnlessCaught({
          code: "file_not_attachable",
          message:
            "This file can't be attached. Attach a file you uploaded in the last day, upload it again if it's older, and leave out file fields you aren't changing.",
        });
      attachedFileIds.add(id);
      return reply(JSON.stringify(file));
    };
    // nowMs is fixed for this evaluation. Keep only successful dates, never guest handles.
    let localDates: Map<string, string> | undefined;
    const localDate: CallDispatch["localDate"] = (zone) => {
      const name = vm.typeof(zone) === "string" ? vm.getString(zone) : "";
      if (name.length <= 64) {
        const cached = localDates?.get(name);
        if (cached) return reply(cached);
        const date = calendarDate(request.nowMs, name);
        if (date) {
          localDates ??= new Map();
          if (localDates.size < 32) localDates.set(name, date);
          return reply(date);
        }
      }
      return refuseUnlessCaught({
        code: "invalid_input",
        message: `${JSON.stringify(name.slice(0, 64))} isn't a time zone name, such as "Asia/Singapore".`,
      });
    };
    const sha256: CallDispatch["sha256"] = (textJson) => {
      try {
        beforeDeadline();
        // The guest asks with no text first, so a loop that catches the timeout stops copying large texts.
        if (textJson === undefined) return vm.undefined;
        if (vm.typeof(textJson) !== "string")
          throw new AppBackendRuntimeError({
            code: "invalid_input",
            message: "ctx.sha256 takes text.",
          });
        // JSON keeps a NUL and a lone surrogate, which QuickJS's string copy would cut or change.
        const text = JSON.parse(vm.getString(textJson)) as string;
        const bytes = Buffer.byteLength(text);
        const maxBytes = Math.max(request.limits.inputBytes, request.limits.queryBytes);
        if (bytes > maxBytes)
          throw new AppBackendLimitError(
            appBackendLimit("ctx.sha256 text", maxBytes, bytes, "bytes"),
          );
        return reply(createHash("sha256").update(utf8(text)).digest("hex"));
      } catch (error) {
        return failed(error);
      }
    };
    state.activeCall = {
      shouldInterrupt: () => (interrupted ||= performance.now() >= deadline),
      query: callback(false),
      execute: callback(true),
      refuse,
      attach,
      localDate,
      sha256,
      search,
    };
    if (!sourceSnap) {
      if (!room(request.source)) throw failGuest(memoryLimit);
      const clockBefore = state.clockCalls,
        randBefore = instance.randomState?.getBigUint64(0, true) ?? 0n,
        loaded = vm.evalCode(request.source, "app-backend.js");
      if (loaded.error) throw failThrown(loaded.error, "App operation source failed.");
      loaded.value.dispose();
      if (persistent && !knownSource && instance.bootSnap && !state.tainted) {
        const deterministic =
          (instance.randomState?.getBigUint64(0, true) ?? 0n) === randBefore &&
          state.clockCalls === clockBefore &&
          !interrupted &&
          !state.exhausted;
        instance.sourceSnap = {
          source: request.source,
          stackBytes: request.limits.stackBytes,
          snap: deterministic
            ? captureSnapshot(instance.raw, instance.bootSnap.end + MAX_SOURCE_SNAP_DELTA)
            : undefined,
        };
        // Every later operation with this source starts from its snapshot; evaluate replaces the instance for any other.
        if (instance.sourceSnap.snap) instance.bootSnap = undefined;
      }
    }
    const parts = [request.callerJson, request.inputJson, request.requestId, request.secret].map(
      copy,
    );
    const args = parts.every(Boolean)
      ? [parts[0]!, parts[1]!, vm.newNumber(request.nowMs), parts[2]!, parts[3]!]
      : undefined;
    if (!args || args[2].value === 0) throw failGuest(memoryLimit);
    const init = vm.callFunction(initContext, vm.undefined, ...args);
    if (init.error) throw failGuest("App operation context could not be initialized.");
    init.value.dispose();
    for (const h of args) h.dispose();
    const operation = copy(request.operation);
    if (!operation) throw failGuest(memoryLimit);
    const result = vm.callFunction(runOperation, vm.undefined, operation);
    if (refusal) throw new AppBackendRuntimeError(refusal);
    if (result.error) {
      // No guest getters or coercion run while formatting an exception.
      if (!interrupted && !state.exhausted) {
        const escaped = thrown.find(({ error }) => vm.sameValue(result.error!, error))?.cause;
        if (escaped instanceof AppBackendLimitError) throw escaped;
        if (escaped) throw new AppBackendRuntimeError(escaped);
      }
      throw failThrown(result.error, "App operation failed.");
    }
    if (vm.typeof(result.value) !== "string") {
      cleanExit = true;
      throw new Error("App operation must return JSON.");
    }
    const out = {
      resultJson: boundedText(
        vm.getString(result.value),
        request.limits.resultBytes,
        "Operation result",
      ),
      attachedFileIds: [...attachedFileIds],
      metrics: { statementCount: statements, rowsRead },
      updateOnly: authState.updateOnly,
      typeRefused,
    };
    cleanExit = true;
    return out;
  } catch (error) {
    // A trap or a failed QuickJS assertion ends the operation's instance, and the operation's code caused it.
    if (error instanceof WebAssembly.RuntimeError) throw guestFailure("App operation failed.");
    if (error instanceof AppBackendRuntimeError || error instanceof AppBackendLimitError)
      cleanExit = true;
    throw error;
  } finally {
    state.activeCall = undefined;
    if (!cleanExit || state.tainted) evictQuickJS(instance);
  }
}
