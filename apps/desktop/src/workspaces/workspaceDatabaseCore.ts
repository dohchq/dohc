import { randomUUID } from "node:crypto";
import { fstatSync, type BigIntStats } from "node:fs";
import { lstat, mkdtemp, open, rm, writeFile, type FileHandle } from "node:fs/promises";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  DOHC_DATABASES_GUARD,
  fileChangedWhileOpeningRefusal,
  folderChangedBeforeWritingRefusal,
  hardLinkedFileRefusal,
  notAFileRefusal,
  notARealFolderRefusal,
} from "@dohc/workspace-core/guard-refusals";
import { sameFsEntry, type FsEntryIdentity } from "@dohc/workspace-core/fs-entry-identity";
import type {
  DatabaseColumnView,
  DatabaseEdit,
  DatabaseEditResult,
  DatabaseOperationInput,
  DatabasePageView,
  DatabaseSnapshotView,
} from "./workspaceDatabaseTypes.ts";
import { UNCOUNTABLE_LOG_VERSION } from "./workspaceDatabaseProtocol.ts";

export const DATABASE_MAX_ROWS = 1000;
const DATABASE_MAX_TABLES = 200;
export const DATABASE_MAX_CELL_CHARS = 4096;
const DATABASE_PAGE_MAX_BYTES = 8 * 1024 * 1024;

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

// Only scalar cells can round-trip through the inline editor. Keep display-only
// values distinct from real text, even when the text looks like a blob label.
function displayCell(value: SQLOutputValue) {
  if (value instanceof Uint8Array) return { preview: `<blob ${value.byteLength} bytes>` };
  if (typeof value === "bigint") {
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : { preview: String(value) };
  }
  if (typeof value === "string" && value.length > DATABASE_MAX_CELL_CHARS) {
    return { preview: value.slice(0, DATABASE_MAX_CELL_CHARS) + "…" };
  }
  return value;
}

function displayedRowBytes(row: Record<string, ReturnType<typeof displayCell>>): number {
  let bytes = 2;
  for (const [key, value] of Object.entries(row)) {
    bytes += Buffer.byteLength(key) + 4;
    if (value === null) bytes += 4;
    else if (typeof value === "number") bytes += 8;
    else bytes += Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value));
  }
  return bytes;
}

function tableColumns(db: DatabaseSync, table: string): DatabaseColumnView[] {
  return db
    .prepare(`PRAGMA table_info(${quoteIdent(table)})`)
    .all()
    .map((column) => ({
      name: String(column.name),
      type: String(column.type ?? "").toLowerCase() || "text",
      primaryKey: Number(column.pk) > 0,
      nullable: Number(column.notnull) === 0,
    }));
}

function rawTableRows(db: DatabaseSync, table: string, offset: number) {
  const from = `FROM ${quoteIdent(table)} LIMIT ${DATABASE_MAX_ROWS} OFFSET ?`;
  let statement = db.prepare(`SELECT * ${from}`);
  // SELECT * includes generated columns that table_info omits. Use a name
  // that SQLite resolves to the hidden key and that no result cell can replace.
  const names = new Set(statement.columns().map(({ name }) => name.toLowerCase()));
  let rowIdColumn = ["rowid", "_rowid_", "oid"].find((key) => !names.has(key));
  if (rowIdColumn) {
    try {
      statement = db.prepare(`SELECT ${rowIdColumn} AS ${rowIdColumn}, * ${from}`);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes(`no such column: ${rowIdColumn}`))
        throw error;
      rowIdColumn = undefined; // WITHOUT ROWID
    }
  }
  // A malformed text key can decode to the same string as another row's
  // valid key. Keep the original bytes for comparison in this DB's encoding.
  const keys = rowIdColumn ? [] : tableColumns(db, table).filter((column) => column.primaryKey);
  const key = keys.length === 1 ? keys[0]!.name : undefined;
  let bytesColumn = "__key_bytes";
  if (key) {
    while (names.has(bytesColumn)) bytesColumn += "_";
    const id = quoteIdent(key);
    statement = db.prepare(
      `SELECT *, CASE WHEN typeof(${id}) = 'text' THEN CAST(${id} AS BLOB) END AS ${bytesColumn} ${from}`,
    );
  }
  statement.setReadBigInts(true);
  return { rawRows: statement.all(offset), rowIdColumn, key, bytesColumn };
}

function hasTableRowAtOffset(db: DatabaseSync, table: string, offset: number): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM ${quoteIdent(table)} LIMIT 1 OFFSET ?`).get(offset));
}

function tablePage(
  db: DatabaseSync,
  resultPath: string,
  table: string,
  offset: number,
): DatabasePageView & { rowIdColumn?: string } {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new Error("Database page offset must be a non-negative integer.");
  }
  const { rawRows, rowIdColumn, key, bytesColumn } = rawTableRows(db, table, offset);
  const exact = key && db.prepare("SELECT CAST(? AS BLOB) = ? AS matches");
  const rows: Array<Record<string, unknown>> = [];
  let bytes = 0;
  for (const rawRow of rawRows) {
    const original = rawRow[bytesColumn];
    if (key) delete rawRow[bytesColumn];
    const row = Object.fromEntries(
      Object.entries(rawRow).map(([key, value]) => [key, displayCell(value)]),
    );
    if (key && exact && original instanceof Uint8Array) {
      const value = row[key];
      if (typeof value === "string" && !exact.get(value, original)?.matches) {
        row[key] = { preview: value };
      }
    }
    const rowBytes = displayedRowBytes(row);
    if (rows.length > 0 && bytes + rowBytes > DATABASE_PAGE_MAX_BYTES) break;
    rows.push(row);
    bytes += rowBytes;
  }
  const hasMore =
    rows.length < rawRows.length ||
    (rawRows.length === DATABASE_MAX_ROWS && hasTableRowAtOffset(db, table, offset + rows.length));
  return {
    path: resultPath,
    table,
    rowIdColumn,
    offset,
    rows,
    nextOffset: hasMore ? offset + rows.length : null,
  };
}

export function readDatabaseSnapshotAtPath(
  absolutePath: string,
  resultPath: string,
): DatabaseSnapshotView {
  const db = new DatabaseSync(absolutePath, { readOnly: true });
  try {
    const tableNames = db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name LIMIT ${DATABASE_MAX_TABLES}`,
      )
      .all()
      .map((row) => String(row.name));
    return {
      path: resultPath,
      tables: tableNames.map((name) => {
        const page = tablePage(db, resultPath, name, 0);
        return {
          name,
          rowIdColumn: page.rowIdColumn,
          columns: tableColumns(db, name),
          rows: page.rows,
          nextOffset: page.nextOffset,
        };
      }),
    };
  } finally {
    db.close();
  }
}

export function readDatabasePageAtPath(input: {
  absolutePath: string;
  resultPath: string;
  table: string;
  offset: number;
}): DatabasePageView {
  const db = new DatabaseSync(input.absolutePath, { readOnly: true });
  try {
    return tablePage(db, input.resultPath, input.table, input.offset);
  } finally {
    db.close();
  }
}

async function withTemporaryDatabase<T>(
  bytes: Uint8Array,
  run: (absolutePath: string) => T,
): Promise<T> {
  const temporaryRoot = await mkdtemp(join(tmpdir(), "dohc-database-worker-snapshot-"));
  try {
    const absolutePath = join(temporaryRoot, `${randomUUID()}.sqlite`);
    await writeFile(absolutePath, bytes, { flag: "wx", mode: 0o600 });
    return run(absolutePath);
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
}

export function readDatabaseSnapshotFromBytesInWorker(
  bytes: Uint8Array,
  resultPath: string,
): Promise<DatabaseSnapshotView> {
  return withTemporaryDatabase(bytes, (absolutePath) =>
    readDatabaseSnapshotAtPath(absolutePath, resultPath),
  );
}

export function readDatabasePageFromBytesInWorker(input: {
  bytes: Uint8Array;
  resultPath: string;
  table: string;
  offset: number;
}): Promise<DatabasePageView> {
  return withTemporaryDatabase(input.bytes, (absolutePath) =>
    readDatabasePageAtPath({ ...input, absolutePath }),
  );
}

function runEdit(db: DatabaseSync, edit: DatabaseEdit): void {
  const table = quoteIdent(edit.table);
  const primaryKey = quoteIdent(edit.pkColumn);
  const entries = Object.entries(edit.payload);
  if (!entries.length) throw new Error("Choose a column to edit.");
  const set = entries.map(([column]) => quoteIdent(column) + " = ?").join(", ");
  const { changes } = db
    .prepare(`UPDATE ${table} SET ${set} WHERE ${primaryKey} = ?`)
    .run(
      ...entries.map(([, value]) =>
        typeof value === "number" && Number.isSafeInteger(value) ? BigInt(value) : value,
      ),
      edit.rowId,
    );
  if (changes !== 1) {
    throw new Error("The edit must match exactly one row. Reload the table and try again.");
  }
}

interface LoggedOperations {
  lines: number;
  highest: number;
  /** A line has a numeric version that is not a safe integer. */
  uncountable: boolean;
}

// Enough to tell that a log is still the file dohc last read or appended to.
// A sync that replaces the log, or anything that writes it, changes at least
// one of these, except another writer rewriting a line in place, at the same
// size, during dohc's own append.
type LogVersion = readonly [
  dev: bigint,
  ino: bigint,
  size: bigint,
  mtimeNs: bigint,
  ctimeNs: bigint,
];

function logVersion(stats: BigIntStats): LogVersion {
  return [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs];
}

function sameLogVersion(a: LogVersion, b: LogVersion): boolean {
  return a.every((value, index) => value === b[index]);
}

// What each log said when this thread last read or appended to it.
const readLogs = new Map<string, LoggedOperations & { version: LogVersion }>();

// What the log says about numbers already given out: how many operations it
// holds, and the highest number among them. Another computer can add any
// number anywhere in the log, so a changed log is read whole, a line at a
// time. An unchanged one is not read again.
async function loggedOperations(logPath: string, handle: FileHandle): Promise<LoggedOperations> {
  const version = logVersion(fstatSync(handle.fd, { bigint: true }));
  const known = readLogs.get(logPath);
  if (known && sameLogVersion(known.version, version)) return known;
  let lines = 0;
  let highest = 0;
  let uncountable = false;
  for await (const line of handle.readLines({ encoding: "utf8", autoClose: false })) {
    if (line.trim().length === 0) continue;
    lines += 1;
    let number: unknown;
    try {
      ({ version: number } = JSON.parse(line) as { version?: unknown });
    } catch {
      // A line that does not parse names no number, but still counts as one.
    }
    if (typeof number !== "number") continue;
    // An earlier dohc wrote numbers past the safe range, where adding one
    // can give the same number back.
    if (!Number.isSafeInteger(number)) uncountable = true;
    else if (number > highest) highest = number;
  }
  readLogs.set(logPath, { lines, highest, uncountable, version });
  return { lines, highest, uncountable };
}

function openCounter(statePath: string): DatabaseSync {
  const state = new DatabaseSync(statePath);
  state.exec("PRAGMA synchronous=FULL");
  state.exec(
    "CREATE TABLE IF NOT EXISTS database_operation_state (key TEXT PRIMARY KEY, value INTEGER NOT NULL)",
  );
  return state;
}

async function reserveOperationVersion(
  input: {
    logPath: string;
    statePath: string;
  },
  handle: FileHandle,
): Promise<number> {
  const state = openCounter(input.statePath);
  try {
    state.exec("BEGIN IMMEDIATE");
    const row = state
      .prepare("SELECT value FROM database_operation_state WHERE key = 'last_version'")
      .get();
    // The next number comes after this computer's counter and after every
    // number in the shared log, which another computer may have added to.
    // The counter covers numbers a sync dropped from the log. Without a
    // counter, every line in the log counts as a number given out.
    const logged = await loggedOperations(input.logPath, handle);
    if (logged.uncountable) {
      throw Object.assign(
        new Error("The operations log has a version past the safe integer range."),
        { code: UNCOUNTABLE_LOG_VERSION },
      );
    }
    const currentVersion = Math.max(row ? Number(row.value) : logged.lines, logged.highest);
    const version = currentVersion + 1;
    // Past the safe range, adding one can give the same number back.
    if (!Number.isSafeInteger(version) || version < 0) {
      throw new Error("Database operation version must be a non-negative integer");
    }
    state
      .prepare(
        "INSERT INTO database_operation_state (key, value) VALUES ('last_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(version);
    state.exec("COMMIT");
    return version;
  } finally {
    state.close();
  }
}

async function withOperationLog<T>(
  input: { logPath: string; storageIdentity: FsEntryIdentity },
  run: (
    append: (operation: DatabaseOperationInput & { version: number }) => Promise<void>,
    handle: FileHandle,
    restore: (transactionOpen: boolean) => Promise<void>,
  ) => Promise<T>,
): Promise<T> {
  const { logPath, storageIdentity } = input;
  const folderGuard = {
    ...DOHC_DATABASES_GUARD,
    path: `.dohc/databases/${basename(dirname(logPath))}`,
  };
  const checkFolder = async () => {
    const stats = await lstat(dirname(logPath), { bigint: true });
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error(notARealFolderRefusal(folderGuard, stats));
    }
    if (sameFsEntry(storageIdentity, stats) !== "same") {
      throw new Error(folderChangedBeforeWritingRefusal(folderGuard));
    }
  };
  // Refuse a queued edit before creating its log in a replacement folder.
  await checkFolder();
  const guard = {
    ...DOHC_DATABASES_GUARD,
    path: `.dohc/databases/${basename(dirname(logPath))}/operations.jsonl`,
  };
  const checkFile = (stats: BigIntStats) => {
    if (!stats.isFile()) throw new Error(notAFileRefusal(guard, stats));
    if (stats.nlink > 1n) throw new Error(hardLinkedFileRefusal(guard));
  };
  const before = await lstat(logPath, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (before) checkFile(before);
  const handle = await open(logPath, before ? "a+" : "ax+", 0o600);
  let restoreHandle: FileHandle | undefined;
  let synced = false;
  try {
    // Windows cannot truncate an append-mode handle. Open both before SQLite locks.
    const writable = (restoreHandle = await open(logPath, "r+"));
    const checkLog = async () => {
      const opened = await handle.stat({ bigint: true });
      const writableStats = await writable.stat({ bigint: true });
      const named = await lstat(logPath, { bigint: true });
      checkFile(opened);
      checkFile(writableStats);
      checkFile(named);
      if (
        sameFsEntry(opened, writableStats) !== "same" ||
        sameFsEntry(opened, named) !== "same" ||
        (before && sameFsEntry(before, opened) !== "same")
      ) {
        throw new Error(fileChangedWhileOpeningRefusal(guard));
      }
    };
    await checkLog();
    // Opening the log can yield. Recheck that it opened in the folder dohc checked.
    await checkFolder();
    let pendingAppend: { size: number; line: Buffer } | undefined;
    const restore = async (transactionOpen: boolean) => {
      readLogs.delete(logPath);
      if (!pendingAppend) return;
      if (!transactionOpen) {
        throw new Error("Cannot restore the operations log after the SQLite transaction ended.");
      }
      await checkLog();
      const { size, line } = pendingAppend;
      const after = await writable.stat();
      if (after.size < size || after.size > size + line.byteLength) {
        throw new Error("Cannot restore the operations log because its tail changed.");
      }
      const tail = Buffer.alloc(after.size - size);
      let offset = 0;
      while (offset < tail.byteLength) {
        const { bytesRead } = await writable.read(
          tail,
          offset,
          tail.byteLength - offset,
          size + offset,
        );
        if (bytesRead === 0)
          throw new Error("Cannot read the operations log tail for restoration.");
        offset += bytesRead;
      }
      if (!tail.equals(line.subarray(0, tail.byteLength))) {
        throw new Error("Cannot restore the operations log because its tail changed.");
      }
      await writable.truncate(size);
      await writable.sync();
    };
    return await run(
      async (operation) => {
        await checkLog();
        const line = `${JSON.stringify(operation)}\n`;
        const beforeAppend = logVersion(fstatSync(handle.fd, { bigint: true }));
        pendingAppend = { size: Number(beforeAppend[2]), line: Buffer.from(line, "utf8") };
        await handle.appendFile(line, "utf8");
        await handle.sync();
        const after = fstatSync(handle.fd, { bigint: true });
        // When only this line went in since dohc last read the log, the next edit
        // needn't read it again. Anything else makes it read the whole log.
        const known = readLogs.get(logPath);
        if (
          known &&
          sameLogVersion(known.version, beforeAppend) &&
          after.size === beforeAppend[2] + BigInt(Buffer.byteLength(line))
        ) {
          readLogs.set(logPath, {
            ...known,
            lines: known.lines + 1,
            highest: Math.max(known.highest, operation.version),
            version: logVersion(after),
          });
        } else {
          readLogs.delete(logPath);
        }
        synced = true;
      },
      handle,
      restore,
    );
  } finally {
    for (const opened of [restoreHandle, handle]) {
      await opened?.close().catch((error) => {
        if (synced)
          console.error("[desktop] database operation log close failed after sync:", error);
      });
    }
  }
}

function assertNonEmptyOperationString(value: string, field: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Database operation ${field} must be a non-empty string`);
  }
}

function validateOperationInput(input: DatabaseOperationInput): void {
  assertNonEmptyOperationString(input.operationId, "operationId");
  assertNonEmptyOperationString(input.databasePath, "databasePath");
  assertNonEmptyOperationString(input.table, "table");
  assertNonEmptyOperationString(input.rowId, "rowId");
  if (!Number.isFinite(input.appliedAt) || input.appliedAt < 0) {
    throw new Error("Database operation appliedAt must be a valid timestamp");
  }
}

export async function editDatabaseAtPath(input: {
  absolutePath: string;
  resultPath: string;
  logPath: string;
  statePath: string;
  storageIdentity: FsEntryIdentity;
  edit: DatabaseEdit;
  operation: DatabaseOperationInput;
}): Promise<DatabaseEditResult> {
  validateOperationInput(input.operation);
  return withOperationLog(input, async (append, handle, restore) => {
    const version = await reserveOperationVersion(input, handle);
    const operation = {
      ...input.operation,
      version,
      pkColumn: input.edit.pkColumn,
      rowIdType: typeof input.edit.rowId,
    };
    const db = new DatabaseSync(input.absolutePath);
    let transactionOpen = false;
    try {
      db.exec("BEGIN IMMEDIATE");
      transactionOpen = true;
      runEdit(db, input.edit);
      const page = tablePage(db, input.resultPath, input.edit.table, 0);
      await append(operation);
      db.exec("COMMIT");
      transactionOpen = false;
      return {
        path: input.resultPath,
        table: input.edit.table,
        page: {
          offset: page.offset,
          rows: page.rows,
          nextOffset: page.nextOffset,
        },
        version,
      };
    } catch (error) {
      if (transactionOpen) {
        await restore(db.isTransaction).catch((restoreError) => {
          console.error("[desktop] database operation log restore failed:", restoreError);
        });
        try {
          if (db.isTransaction) db.exec("ROLLBACK");
        } catch {
          // Preserve the original edit or durable-log failure.
        }
      }
      throw error;
    } finally {
      db.close();
    }
  });
}
