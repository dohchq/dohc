import { randomFillSync } from "node:crypto";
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

interface Allocator {
  _malloc(bytes: number): number;
  _free(pointer: number): void;
}
type CallbackResult = QuickJSHandle | { error: QuickJSHandle };
interface CallDispatch {
  shouldInterrupt(): boolean;
  query(sqlValue: QuickJSHandle, paramsValue: QuickJSHandle): CallbackResult;
  execute(sqlValue: QuickJSHandle, paramsValue: QuickJSHandle): CallbackResult;
  refuse(code: QuickJSHandle, message: QuickJSHandle): CallbackResult;
  attach(fileId: QuickJSHandle): CallbackResult;
  localDate(zone: QuickJSHandle): CallbackResult;
}
type QuickJSInstance = Awaited<ReturnType<typeof createQuickJSInstance>>;

const seedBuf = new Uint32Array(4);
const BOOTSTRAP = `(() => {
  const parse = JSON.parse, stringify = JSON.stringify, freeze = Object.freeze, keys = Object.keys,
    hasOwn = Object.hasOwn, finite = Number.isFinite, isArray = Array.isArray, JsError = Error;
  const q = globalThis.__query, e = globalThis.__execute, refuse = globalThis.__refuse,
    attach = globalThis.__attach, localDate = globalThis.__localDate;
  delete globalThis.__query; delete globalThis.__execute; delete globalThis.__refuse;
  delete globalThis.__attach; delete globalThis.__localDate;
  let s0 = 1, s1 = 2, s2 = 3, s3 = 4, trackRandom = false, randomTouched = false;
  const nextU32 = () => {
    s0 >>>= 0; s1 >>>= 0; s2 >>>= 0; s3 >>>= 0;
    let t = (s0 + s1) | 0; s0 = s1 ^ (s1 >>> 9); s1 = (s2 + (s2 << 3)) | 0;
    s2 = (s2 << 21) | (s2 >>> 11); s3 = (s3 + 1) | 0; t = (t + s3) | 0; s2 = (s2 + t) | 0;
    return t >>> 0;
  };
  const reseed = (a, b, c, d) => { s0 = a >>> 0; s1 = b >>> 0; s2 = c >>> 0; s3 = d >>> 0; for (let i = 0; i < 12; i++) nextU32(); };
  const random = () => { if (trackRandom) randomTouched = true; return ((nextU32() >>> 6) * 134217728 + (nextU32() >>> 5)) / 9007199254740992; };
  Object.defineProperty(Math, 'random', { value: random, writable: true, enumerable: false, configurable: true });
  const deepFreeze = value => {
    if (value && typeof value === 'object') {
      const names = keys(value);
      for (let i = 0; i < names.length; i++) deepFreeze(value[names[i]]);
      freeze(value);
    }
    return value;
  };
  const scalar = value => value === null || typeof value === 'string' || (typeof value === 'number' && finite(value));
  const bind = params => { if (!isArray(params)) return 'null'; const bound = []; for (let i = 0; i < params.length; i++) { const value = params[i]; bound[i] = value === undefined ? null : scalar(value) ? value : {}; } return stringify(bound); };
  const db = freeze({ query: (sql, params = []) => parse(q(sql, bind(params))), execute: (sql, params = []) => parse(e(sql, bind(params))) });
  const files = freeze({ attach: id => deepFreeze(parse(attach(id))) });
  const localDateFn = zone => localDate(zone);
  let currentCtx, currentInput;
  globalThis.__guestHooks = [
    (callerJson, inputJson, nowMs, requestId, secret, a, b, c, d) => {
      reseed(a, b, c, d);
      currentInput = deepFreeze(parse(inputJson));
      currentCtx = freeze({ caller: deepFreeze(parse(callerJson)), db, refuse, files, localDate: localDateFn, nowMs, requestId, secret });
    },
    (a, b, c, d) => { if (a !== undefined) reseed(a, b, c, d); trackRandom = true; randomTouched = false; },
    () => { trackRandom = false; return randomTouched; },
    operation => {
      const ctx = currentCtx, input = currentInput; currentCtx = undefined; currentInput = undefined;
      const operations = globalThis.operations;
      if (!operations || !hasOwn(operations, operation) || typeof operations[operation] !== 'function') throw JsError('Unknown app operation.');
      const result = operations[operation](ctx, input);
      if (result && typeof result.then === 'function') throw JsError('App operations must be synchronous.');
      const output = stringify(result);
      if (typeof output !== 'string') throw JsError('App operation must return JSON.');
      return output;
    },
  ];
})();`;

function captureSnapshot(raw: Uint8Array): Uint8Array {
  let end = raw.length;
  while (end > 0 && raw[end - 1] === 0) end -= 1;
  return raw.slice(0, end);
}
function restoreSnapshot(instance: QuickJSInstance, bytes: Uint8Array): void {
  instance.raw.set(bytes);
  instance.raw.fill(0, bytes.length);
  instance.state.exhausted = false;
}

/**
 * A QuickJS instance with fixed linear memory. One-shot evaluations use a fresh instance;
 * persistent workers restore linear memory bit-for-bit from a clean pre-operation snapshot
 * before every operation so no operation reads memory or state left by an earlier one.
 * QuickJS's own memory limit cannot count allocations in this build, so the memory's fixed size is the limit.
 */
async function createQuickJSInstance(memoryBytes: number, cacheable: boolean) {
  const pages = memoryBytes / WASM_PAGE_BYTES,
    wasmMemory = new WebAssembly.Memory({ initial: pages, maximum: pages });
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
    onAbort: () => {
      state.tainted = true;
    },
    onExit: () => {
      state.tainted = true;
    },
    // The memory starts at its limit. Emscripten asks to resize it only when an allocation does not fit,
    // and refuses a resize past 2 GiB without asking the memory, so the resize import records every refusal.
    instantiateWasm(
      imports: WebAssembly.Imports,
      onSuccess: (instance: WebAssembly.Instance) => void,
    ) {
      const glue = imports.a as Record<string, unknown>;
      const names = Object.keys(glue).filter((name) => typeof glue[name] === "function");
      const resizes = names.filter((name) => /\.grow\(/.test(String(glue[name])));
      if (resizes.length !== 1) throw new Error("QuickJS's memory resize import changed.");
      const clocks = names.filter((name) => /Date\.now\(\)/.test(String(glue[name])));
      if (clocks.length !== 1) throw new Error("QuickJS's clock import changed.");
      const freeRefs = names.filter((name) => /freeHostRef/.test(String(glue[name])));
      if (freeRefs.length !== 1) throw new Error("QuickJS's host-ref import changed.");
      glue[resizes[0]] = () => ((state.exhausted = true), false);
      for (const name of names) {
        const fn = glue[name] as (...args: unknown[]) => unknown;
        if (/Date\.now\(\)|new Date/.test(String(fn)))
          glue[name] = (...args: unknown[]) => ((state.clockCalls += 1), fn(...args));
      }
      const origFreeHostRef = glue[freeRefs[0]] as (...args: unknown[]) => unknown;
      glue[freeRefs[0]] = (...args: unknown[]) => {
        if (booted) state.tainted = true;
        return origFreeHostRef(...args);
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
  const module: QuickJSWASMModule = await newQuickJSWASMModuleFromVariant(
    newVariant(RELEASE_SYNC, { wasmMemory, emscriptenModule }),
  );
  const heap = allocator;
  if (!heap) throw new Error("QuickJS did not start.");
  const runtime = module.newRuntime();
  runtime.removeModuleLoader();
  const vm = runtime.newContext();
  const memoryLimit = `App operation needed more than its ${memoryBytes / MiB} MiB memory limit, so it stopped.`;
  // Prime cached static handles and the pre-allocated memory-limit error before capturing the snapshot.
  void vm.undefined;
  void vm.null;
  void vm.true;
  void vm.false;
  void vm.global;
  const limitHandle = vm.newError(memoryLimit);
  const limitError: JSValue = new StaticLifetime(limitHandle.value as JSValuePointer, runtime);
  runtime.setInterruptHandler(
    () => state.activeCall !== undefined && state.activeCall.shouldInterrupt(),
  );
  const bindHost = (
    prop: string,
    name: string,
    fn: (...args: QuickJSHandle[]) => CallbackResult,
  ) => {
    const handle = vm.newFunction(name, fn);
    vm.setProp(vm.global, prop, handle);
    handle.dispose();
  };
  bindHost("__query", "query", (sql, params) => state.activeCall!.query(sql, params));
  bindHost("__execute", "execute", (sql, params) => state.activeCall!.execute(sql, params));
  bindHost("__refuse", "refuse", (code, msg) => state.activeCall!.refuse(code, msg));
  bindHost("__attach", "attach", (fileId) => state.activeCall!.attach(fileId));
  bindHost("__localDate", "localDate", (zone) => state.activeCall!.localDate(zone));
  const boot = vm.evalCode(BOOTSTRAP);
  if (boot.error) {
    boot.error.dispose();
    throw new Error("App operation context could not be initialized.");
  }
  boot.value.dispose();
  const hookArray = vm.getProp(vm.global, "__guestHooks");
  const hooks = [
    vm.getProp(hookArray, 0),
    vm.getProp(hookArray, 1),
    vm.getProp(hookArray, 2),
    vm.getProp(hookArray, 3),
  ] as const;
  hookArray.dispose();
  vm.evalCode("delete globalThis.__guestHooks;").dispose();
  const raw = new Uint8Array(wasmMemory.buffer);
  booted = true;
  return {
    memoryBytes,
    memoryLimit,
    runtime,
    vm,
    raw,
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
    bootSnap: cacheable ? captureSnapshot(raw) : undefined,
    sourceSnap: undefined as { source: string; stackBytes: number; bytes: Uint8Array } | undefined,
    cleanSource: undefined as string | undefined,
    cleanStackBytes: 0,
  };
}

// Persistent workers keep at most one live Wasm instance to stay within their peak-RSS cap.
let cached: QuickJSInstance | undefined;
async function acquireQuickJS(memoryBytes: number, persistent: boolean): Promise<QuickJSInstance> {
  if (!persistent) return createQuickJSInstance(memoryBytes, false);
  if (cached && cached.memoryBytes === memoryBytes && !cached.state.tainted) return cached;
  cached = undefined;
  const fresh = await createQuickJSInstance(memoryBytes, true);
  cached = fresh;
  return fresh;
}
function evictQuickJS(instance: QuickJSInstance): void {
  instance.state.tainted = true;
  if (cached === instance) cached = undefined;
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
  const instance = await acquireQuickJS(
    request.limits.memoryBytes,
    Boolean(options.persistentConnection),
  );
  return run(instance, db, request, options, authState);
}

function run(
  instance: QuickJSInstance,
  db: DatabaseSync,
  request: GuestRequest,
  options: GuestOptions,
  authState: AuthorizerState,
): { resultJson: string; attachedFileIds: string[]; metrics: OperationMetrics } {
  const { runtime, vm, limitError, room, memoryLimit, hooks, state } = instance;
  const [initContext, beginSource, endSource, runOperation] = hooks;
  const persistent = Boolean(options.persistentConnection);
  const sourceHit =
    persistent &&
    instance.sourceSnap?.source === request.source &&
    instance.sourceSnap.stackBytes === request.limits.stackBytes;
  const promoting =
    persistent &&
    !sourceHit &&
    instance.cleanSource === request.source &&
    instance.cleanStackBytes === request.limits.stackBytes;
  if (sourceHit) restoreSnapshot(instance, instance.sourceSnap!.bytes);
  else if (instance.bootSnap) restoreSnapshot(instance, instance.bootSnap);
  runtime.setMaxStackSize(request.limits.stackBytes);
  const deadline = performance.now() + request.limits.evaluationMs;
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
  let statements = 0;
  let rowsRead = 0;
  let resourceLimit: AppBackendLimitError | undefined;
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
  const thrown: { error: QuickJSHandle; refusal: AppOperationRefusal }[] = [];
  const refuseUnlessCaught = (refusal: AppOperationRefusal) => {
    const failed = fail(refusal.message);
    if (failed.error !== limitError) thrown.push({ error: failed.error.dup(), refusal });
    return failed;
  };
  const callback = (write: boolean): CallDispatch["query"] => {
    return (sqlValue, paramsValue) => {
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
    };
  };
  const seedHandles = (): QuickJSHandle[] => {
    randomFillSync(seedBuf);
    return Array.from(seedBuf, (value) => vm.newNumber(value));
  };
  const initRequestContext = (): void => {
    const caller = copy(request.callerJson),
      input = copy(request.inputJson),
      requestId = copy(request.requestId),
      secret = copy(request.secret);
    if (!caller || !input || !requestId || !secret) throw failGuest(memoryLimit);
    const args = [caller, input, vm.newNumber(request.nowMs), requestId, secret, ...seedHandles()];
    if (args.some((handle) => handle.value === 0)) throw failGuest(memoryLimit);
    const init = vm.callFunction(initContext, vm.undefined, ...args);
    if (init.error) throw failGuest("App operation context could not be initialized.");
    init.value.dispose();
    for (const handle of args) handle.dispose();
  };
  const loadRequestSource = (reseedBeforeLoad: boolean): boolean => {
    if (!room(request.source)) throw failGuest(memoryLimit);
    const clockBefore = state.clockCalls;
    const beginArgs = reseedBeforeLoad ? seedHandles() : [];
    if (beginArgs.some((handle) => handle.value === 0)) throw failGuest(memoryLimit);
    const began = vm.callFunction(beginSource, vm.undefined, ...beginArgs);
    if (began.error) throw failGuest("App operation source failed.");
    began.value.dispose();
    for (const handle of beginArgs) handle.dispose();
    const loaded = vm.evalCode(request.source, "app-backend.js");
    if (loaded.error) throw failGuest("App operation source failed.");
    loaded.value.dispose();
    const done = vm.callFunction(endSource, vm.undefined);
    if (done.error) throw failGuest("App operation source failed.");
    const randomTouched = vm.sameValue(done.value, vm.true);
    done.value.dispose();
    return (
      !randomTouched &&
      state.clockCalls === clockBefore &&
      !interrupted &&
      !state.exhausted &&
      !state.tainted
    );
  };
  state.activeCall = {
    shouldInterrupt: () => (interrupted ||= performance.now() >= deadline),
    query: callback(false),
    execute: callback(true),
    refuse(code, message) {
      if (vm.typeof(code) !== "string" || vm.typeof(message) !== "string")
        return fail("Invalid refusal.");
      const copiedCode = vm.getString(code),
        copiedMessage = vm.getString(message);
      if (!/^[a-z][a-z0-9_]{0,63}$/.test(copiedCode) || Buffer.byteLength(copiedMessage) > 1024)
        return fail("Invalid refusal.");
      refusal ??= { code: copiedCode, message: copiedMessage };
      return fail("App operation refused.");
    },
    attach(fileId) {
      if (request.readOnly || vm.typeof(fileId) !== "string")
        return fail("File attachment is unavailable.");
      const id = vm.getString(fileId),
        file = request.files.find((file) => file.fileId === id);
      if (!file) return fail("Unknown app file.");
      attachedFileIds.add(id);
      return reply(JSON.stringify(file));
    },
    localDate(zone) {
      const name = vm.typeof(zone) === "string" ? vm.getString(zone) : "";
      const date = name.length <= 64 ? calendarDate(request.nowMs, name) : undefined;
      return date
        ? reply(date)
        : refuseUnlessCaught({
            code: "invalid_input",
            message: `${JSON.stringify(name.slice(0, 64))} isn't a time zone name, such as "Asia/Singapore".`,
          });
    },
  };
  // Restore is the cleanup: per-call handles are never disposed after a restore or failure,
  // because the next operation overwrites linear memory bit-for-bit from a clean snapshot.
  try {
    if (sourceHit) initRequestContext();
    else if (promoting) {
      instance.cleanSource = undefined;
      if (loadRequestSource(true))
        instance.sourceSnap = {
          source: request.source,
          stackBytes: request.limits.stackBytes,
          bytes: captureSnapshot(instance.raw),
        };
      initRequestContext();
    } else {
      initRequestContext();
      if (loadRequestSource(false) && persistent) {
        instance.cleanSource = request.source;
        instance.cleanStackBytes = request.limits.stackBytes;
      }
    }
    const operation = copy(request.operation);
    if (!operation) throw failGuest(memoryLimit);
    const result = vm.callFunction(runOperation, vm.undefined, operation);
    if (refusal) throw new AppBackendRuntimeError(refusal);
    if (result.error) {
      // No guest getters or coercion run while formatting an exception.
      const failed = !interrupted && !state.exhausted;
      const escaped =
        failed && !resourceLimit
          ? thrown.find(({ error }) => vm.sameValue(result.error!, error))?.refusal
          : undefined;
      if (failed) {
        if (resourceLimit) throw resourceLimit;
        if (escaped) throw new AppBackendRuntimeError(escaped);
      }
      throw failGuest("App operation failed.");
    }
    if (vm.typeof(result.value) !== "string") {
      cleanExit = true;
      throw new Error("App operation must return JSON.");
    }
    const resultJson = boundedText(
      vm.getString(result.value),
      request.limits.resultBytes,
      "Operation result",
    );
    cleanExit = true;
    return {
      resultJson,
      attachedFileIds: [...attachedFileIds],
      metrics: { statementCount: statements, rowsRead },
    };
  } catch (error) {
    // A trap or a failed QuickJS assertion ends the operation's instance, and the operation's code caused it.
    if (error instanceof WebAssembly.RuntimeError) {
      evictQuickJS(instance);
      throw guestFailure("App operation failed.");
    }
    if (error instanceof AppBackendRuntimeError || error instanceof AppBackendLimitError)
      cleanExit = true;
    throw error;
  } finally {
    state.activeCall = undefined;
    if (!cleanExit || state.tainted) evictQuickJS(instance);
  }
}
