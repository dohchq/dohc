import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { DatabaseSync, constants } from "node:sqlite";
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  RELEASE_SYNC,
  StaticLifetime,
} from "quickjs-emscripten";
import type { JSValue, JSValuePointer, QuickJSHandle, QuickJSWASMModule } from "quickjs-emscripten";
import { AppBackendRuntimeError, boundedText, SQLITE_HARD_HEAP_LIMIT_BYTES } from "./protocol.js";
import { AppBackendLimitError, appBackendLimit } from "@dohc/security-contract/app-backend";
import type { AppOperationRefusal, ChildRequest } from "./protocol.js";
import type { OperationMetrics } from "./persistent-protocol.js";

export type GuestRequest = Omit<
  Extract<ChildRequest, { kind: "evaluate" }>,
  "kind" | "directory" | "database"
>;

export interface GuestOptions {
  // Reused connections retain counters from prior operations and host metadata writes.
  persistentConnection?: boolean;
  /** Full schema inventory for connection metadata; grants remain request.tables. */
  schemaTables?: readonly string[];
}

interface AuthorizationOptions extends GuestOptions {
  initializing?: boolean;
  sessionIntrospection?: boolean;
}

const connectionCounters = new Set(["changes", "total_changes", "last_insert_rowid"]);
const unsafeFunctions = new Set([
  "load_extension",
  "readfile",
  "writefile",
  "edit",
  "fts3_tokenizer",
]);
const tableFunctions = ["json_each", "json_tree"];
const persistentRowidTables = new WeakMap<DatabaseSync, ReadonlySet<string>>();
const denials = new WeakMap<DatabaseSync, string>();
const notAllowed = "App operations can't run this kind of SQL statement.";
const implicitRowid =
  "Collection actions cannot use the implicit rowid. Use the table's primary key.";
export function sqlTokens(
  sql: string,
): Array<{ value: string; quoted: boolean; literal: boolean }> {
  const tokens: Array<{ value: string; quoted: boolean; literal: boolean }> = [];
  // Like SQLite, a -- comment ends only at a line feed. A Tcl-style $name(...) parameter is not modelled;
  // schema text cannot hold one, since CREATE TABLE refuses parameters.
  const pattern =
    /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[A-Za-z_][A-Za-z0-9_$]*|[^\s]/g;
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

interface AuthorizerState {
  writable: boolean;
  sessionIntrospection: boolean;
}
function installAuthorizer(
  db: DatabaseSync,
  request: { tables: string[]; readOnly?: boolean },
  {
    initializing = false,
    sessionIntrospection = false,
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
    sessionIntrospection,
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

export function authorize(
  db: DatabaseSync,
  request: { tables: string[]; readOnly?: boolean },
  options: AuthorizationOptions = {},
): void {
  installAuthorizer(db, request, options);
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
  SQLITE_NOMEM = 7;
let quickjsCode: Promise<WebAssembly.Module> | undefined;
const compiledQuickJS = () =>
  (quickjsCode ??= readFile(
    createRequire(createRequire(import.meta.url).resolve("quickjs-emscripten")).resolve(
      "@jitl/quickjs-wasmfile-release-sync/wasm",
    ),
  ).then((bytes) => WebAssembly.compile(bytes)));

interface QuickJS {
  module: QuickJSWASMModule;
  exhausted(): boolean;
  room(text: string): boolean;
}
interface Allocator {
  _malloc(bytes: number): number;
  _free(pointer: number): void;
}

/**
 * A QuickJS instance with a new memory, so no operation reads memory that an earlier one freed.
 * QuickJS's own memory limit cannot count allocations in this build, so the memory's fixed size is the limit.
 */
async function newQuickJS(memoryBytes: number): Promise<QuickJS> {
  const pages = memoryBytes / WASM_PAGE_BYTES,
    wasmMemory = new WebAssembly.Memory({ initial: pages, maximum: pages });
  const code = await compiledQuickJS();
  let exhausted = false,
    allocator: Allocator | undefined;
  const emscriptenModule = {
    // The memory starts at its limit. Emscripten asks to resize it only when an allocation does not fit,
    // and refuses a resize past 2 GiB without asking the memory, so the resize import records every refusal.
    instantiateWasm(
      imports: WebAssembly.Imports,
      onSuccess: (instance: WebAssembly.Instance) => void,
    ) {
      const glue = imports.a as Record<string, unknown>;
      const resizes = Object.keys(glue).filter(
        (name) => typeof glue[name] === "function" && /\.grow\(/.test(String(glue[name])),
      );
      if (resizes.length !== 1) throw new Error("QuickJS's memory resize import changed.");
      glue[resizes[0]] = () => {
        exhausted = true;
        return false;
      };
      return WebAssembly.instantiate(code, imports).then((instance) => {
        onSuccess(instance);
        return instance.exports;
      });
    },
    postRun: [
      (loaded: Allocator) => {
        allocator = loaded;
      },
    ],
  };
  const module = await newQuickJSWASMModuleFromVariant(
    newVariant(RELEASE_SYNC, { wasmMemory, emscriptenModule }),
  );
  const heap = allocator;
  if (!heap) throw new Error("QuickJS did not start.");
  return {
    module,
    exhausted: () => exhausted,
    // The FFI copies a host string into the guest without checking its allocations: first as UTF-8, then as a
    // guest string of up to twice its length. One free block of three times its size holds both.
    room(text) {
      const pointer = heap._malloc(3 * Buffer.byteLength(text) + 4096);
      if (pointer) heap._free(pointer);
      return pointer !== 0;
    },
  };
}

// V8 runs a full garbage collection about every second 24 MiB memory, so a persistent worker makes its next
// instance while it waits for a command. Each instance still serves one operation.
let spare: { memoryBytes: number; quickjs: Promise<QuickJS | undefined> } | undefined;
export function prepareQuickJS(memoryBytes: number): void {
  spare ??= { memoryBytes, quickjs: newQuickJS(memoryBytes).catch(() => undefined) };
}
async function freshQuickJS(memoryBytes: number): Promise<QuickJS> {
  const claimed = spare;
  spare = undefined;
  const ready = claimed?.memoryBytes === memoryBytes ? await claimed.quickjs : undefined;
  return ready ?? newQuickJS(memoryBytes);
}

// The trusted caller owns the transaction and clears authorization before host metadata writes.
export async function evaluate(
  db: DatabaseSync,
  request: GuestRequest,
  options: GuestOptions = {},
): Promise<{ resultJson: string; attachedFileIds: string[]; metrics: OperationMetrics }> {
  if (options.persistentConnection && !persistentRowidTables.has(db)) {
    db.setAuthorizer(null);
    const tables = new Set<string>();
    for (const table of options.schemaTables ?? request.tables) {
      const primary = db
        .prepare(`PRAGMA table_info("${table}")`)
        .all()
        .filter((column) => Number(column.pk) > 0);
      if (
        primary.length === 1 &&
        String(primary[0].type).toUpperCase() === "INTEGER" &&
        !db
          .prepare(`PRAGMA index_list("${table}")`)
          .all()
          .some((index) => index.origin === "pk")
      )
        tables.add(table.toLowerCase());
    }
    persistentRowidTables.set(db, tables);
  }
  const authState = installAuthorizer(db, request, options);
  return run(await freshQuickJS(request.limits.memoryBytes), db, request, options, authState);
}

function run(
  { module, exhausted, room }: QuickJS,
  db: DatabaseSync,
  request: GuestRequest,
  options: GuestOptions,
  authState: AuthorizerState,
): { resultJson: string; attachedFileIds: string[]; metrics: OperationMetrics } {
  const runtime = module.newRuntime();
  runtime.setMaxStackSize(request.limits.stackBytes);
  const deadline = performance.now() + request.limits.evaluationMs;
  let interrupted = false;
  runtime.setInterruptHandler(() => (interrupted ||= performance.now() >= deadline));
  const memoryLimit = `App operation needed more than its ${request.limits.memoryBytes / MiB} MiB memory limit, so it stopped.`;
  // A guest exception after the memory filled is the memory limit, unless the deadline stopped the guest.
  const guestFailure = (message: string) =>
    new Error(
      interrupted
        ? `App operation took longer than its ${request.limits.evaluationMs / 1000}-second time limit, so it stopped.`
        : exhausted()
          ? memoryLimit
          : message,
    );
  runtime.removeModuleLoader();
  const vm = runtime.newContext();
  let statements = 0;
  let rowsRead = 0;
  let resourceLimit: AppBackendLimitError | undefined;
  let refusal: AppOperationRefusal | undefined;
  const attachedFileIds = new Set<string>();
  // Made before the guest runs, so a callback can refuse a copy that does not fit without allocating.
  const limitHandle = vm.newError(memoryLimit),
    limitError: JSValue = new StaticLifetime(limitHandle.value as JSValuePointer, runtime);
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
  const thrown: { error: QuickJSHandle; refusal: AppOperationRefusal }[] = [];
  const refuseUnlessCaught = (refusal: AppOperationRefusal) => {
    const failed = fail(refusal.message);
    if (failed.error !== limitError) thrown.push({ error: failed.error.dup(), refusal });
    return failed;
  };
  const callback = (write: boolean) =>
    vm.newFunction(write ? "execute" : "query", (sqlValue, paramsValue) => {
      try {
        if (options.persistentConnection && !db.isTransaction)
          throw new Error("The app operation transaction ended.");
        if (++statements > request.limits.statements)
          throw new AppBackendLimitError(
            appBackendLimit(
              "Collection action",
              request.limits.statements,
              statements,
              "SQL statements",
            ),
          );
        if (performance.now() >= deadline) {
          interrupted = true;
          throw guestFailure("App database operation limit exceeded.");
        }
        if (vm.typeof(sqlValue) !== "string" || vm.typeof(paramsValue) !== "string")
          throw new Error("Invalid database arguments.");
        const sql = boundedText(
          vm.getString(sqlValue),
          request.limits.sourceBytes,
          "SQL statement",
        );
        if (!hasStatement(sql)) throw new Error("SQL statement is empty.");
        if (
          options.persistentConnection &&
          write &&
          insertsImplicitRowid(sql, persistentRowidTables.get(db)!)
        )
          throw new AppBackendRuntimeError({ code: "sql_not_allowed", message: implicitRowid });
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
        authState.writable = write && request.readOnly === false;
        authState.sessionIntrospection = false;
        let output: string;
        try {
          denials.delete(db);
          const statement = db.prepare(sql);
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
        } finally {
          authState.writable = request.readOnly === false;
          authState.sessionIntrospection = false;
        }
        return reply(output);
      } catch (error) {
        if (error instanceof AppBackendRuntimeError) return refuseUnlessCaught(error.refusal);
        const sqlite =
          error &&
          typeof error === "object" &&
          (error as { code?: unknown }).code === "ERR_SQLITE_ERROR";
        if (error instanceof AppBackendLimitError) resourceLimit = error;
        else if (sqlite && (error as { errcode?: unknown }).errcode === SQLITE_NOMEM) {
          resourceLimit = new AppBackendLimitError(
            `SQL statement exceeded its ${SQLITE_HARD_HEAP_LIMIT_BYTES / MiB} MiB SQLite memory limit.`,
          );
          return fail(resourceLimit.message);
        } else if (sqlite && denials.has(db))
          return refuseUnlessCaught({ code: "sql_not_allowed", message: denials.get(db)! });
        return fail(
          error instanceof Error ? error.message.slice(0, 1024) : "App database operation failed.",
        );
      }
    });
  // Nothing frees the runtime: the instance and its memory are dropped with the operation. Freeing it would only run
  // QuickJS's leak assertions, and some of QuickJS's out-of-memory paths fail them.
  try {
    const query = callback(false),
      execute = callback(true);
    vm.setProp(vm.global, "__query", query);
    vm.setProp(vm.global, "__execute", execute);
    query.dispose();
    execute.dispose();
    const refuse = vm.newFunction("refuse", (code, message) => {
      if (vm.typeof(code) !== "string" || vm.typeof(message) !== "string")
        return fail("Invalid refusal.");
      const copiedCode = vm.getString(code),
        copiedMessage = vm.getString(message);
      if (!/^[a-z][a-z0-9_]{0,63}$/.test(copiedCode) || Buffer.byteLength(copiedMessage) > 1024)
        return fail("Invalid refusal.");
      refusal ??= { code: copiedCode, message: copiedMessage };
      return fail("App operation refused.");
    });
    const attach = vm.newFunction("attach", (fileId) => {
      if (request.readOnly || vm.typeof(fileId) !== "string")
        return fail("File attachment is unavailable.");
      const id = vm.getString(fileId),
        file = request.files.find((file) => file.fileId === id);
      if (!file) return fail("Unknown app file.");
      attachedFileIds.add(id);
      return reply(JSON.stringify(file));
    });
    const localDate = vm.newFunction("localDate", (zone) => {
      const name = vm.typeof(zone) === "string" ? vm.getString(zone) : "";
      const date = name.length <= 64 ? calendarDate(request.nowMs, name) : undefined;
      return date
        ? reply(date)
        : refuseUnlessCaught({
            code: "invalid_input",
            message: `${JSON.stringify(name.slice(0, 64))} isn't a time zone name, such as "Asia/Singapore".`,
          });
    });
    vm.setProp(vm.global, "__refuse", refuse);
    vm.setProp(vm.global, "__attach", attach);
    vm.setProp(vm.global, "__localDate", localDate);
    refuse.dispose();
    attach.dispose();
    localDate.dispose();
    const bootstrap = `(() => {
      const parse = JSON.parse, stringify = JSON.stringify, freeze = Object.freeze, finite = Number.isFinite, isArray = Array.isArray;
      const q = globalThis.__query, e = globalThis.__execute, refuse=globalThis.__refuse, attach=globalThis.__attach, localDate=globalThis.__localDate;
      delete globalThis.__query; delete globalThis.__execute; delete globalThis.__refuse; delete globalThis.__attach; delete globalThis.__localDate;
      const deepFreeze = value => { if (value && typeof value === 'object') { for (const key of Object.keys(value)) deepFreeze(value[key]); freeze(value); } return value; };
      const caller = deepFreeze(parse(${JSON.stringify(request.callerJson)}));
      const input = deepFreeze(parse(${JSON.stringify(request.inputJson)}));
      const scalar = value => value === null || typeof value === 'string' || (typeof value === 'number' && finite(value));
      const bind = params => { if (!isArray(params)) return 'null'; const bound = []; for (let i = 0; i < params.length; i++) { const value = params[i]; bound[i] = value === undefined ? null : scalar(value) ? value : {}; } return stringify(bound); };
      const db = freeze({ query: (sql, params = []) => parse(q(sql, bind(params))), execute: (sql, params = []) => parse(e(sql, bind(params))) });
      const ctx = freeze({ caller, db, refuse, files:freeze({attach:id=>deepFreeze(parse(attach(id)))}), localDate: zone => localDate(zone), nowMs: ${request.nowMs}, requestId: ${JSON.stringify(request.requestId)}, secret: ${JSON.stringify(request.secret)} });
      const hasOwn = Object.hasOwn;
      globalThis.__invokeOperation = () => {
        const operations = globalThis.operations;
        if (!operations || !hasOwn(operations, ${JSON.stringify(request.operation)}) || typeof operations[${JSON.stringify(request.operation)}] !== 'function') throw Error('Unknown app operation.');
        const result = operations[${JSON.stringify(request.operation)}](ctx, input);
        if (result && typeof result.then === 'function') throw Error('App operations must be synchronous.');
        const output = stringify(result);
        if (typeof output !== 'string') throw Error('App operation must return JSON.');
        return output;
      };
    })();`;
    const boot = vm.evalCode(bootstrap);
    if (boot.error) {
      boot.error.dispose();
      throw guestFailure("App operation context could not be initialized.");
    }
    boot.value.dispose();
    const invoke = vm.getProp(vm.global, "__invokeOperation");
    const removed = vm.evalCode("delete globalThis.__invokeOperation;");
    removed.dispose();
    try {
      const loaded = vm.evalCode(request.source, "app-backend.js");
      if (loaded.error) {
        loaded.error.dispose();
        throw guestFailure("App operation source failed.");
      }
      loaded.value.dispose();
      const result = vm.callFunction(invoke, vm.undefined);
      if (refusal) {
        result.dispose();
        throw new AppBackendRuntimeError(refusal);
      }
      if (result.error) {
        // No guest getters or coercion run while formatting an exception.
        const failed = !interrupted && !exhausted();
        const escaped =
          failed && !resourceLimit
            ? thrown.find(({ error }) => vm.sameValue(result.error!, error))?.refusal
            : undefined;
        result.error.dispose();
        if (failed) {
          if (resourceLimit) throw resourceLimit;
          if (escaped) throw new AppBackendRuntimeError(escaped);
        }
        throw guestFailure("App operation failed.");
      }
      try {
        if (vm.typeof(result.value) !== "string")
          throw new Error("App operation must return JSON.");
        return {
          resultJson: boundedText(
            vm.getString(result.value),
            request.limits.resultBytes,
            "Operation result",
          ),
          attachedFileIds: [...attachedFileIds],
          metrics: {
            statementCount: statements,
            rowsRead,
          },
        };
      } finally {
        result.value.dispose();
      }
    } finally {
      invoke.dispose();
    }
  } catch (error) {
    // A trap or a failed QuickJS assertion ends the operation's instance, and the operation's code caused it.
    if (error instanceof WebAssembly.RuntimeError) throw guestFailure("App operation failed.");
    throw error;
  }
}
