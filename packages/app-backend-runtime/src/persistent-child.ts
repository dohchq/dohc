import {
  constants as fsConstants,
  copyFileSync,
  lstatSync,
  openSync,
  closeSync,
  readFileSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync, constants, type StatementSync } from "node:sqlite";
import {
  datasetNumberText,
  migratedDatasetNumber,
} from "@dohc/security-contract/dataset-conversion";
import { authorize, evaluate, hasStatement, restoreIdleQuickJS, sqlTokens } from "./guest.js";
import {
  AppBackendLimitError,
  appBackendLimit,
  parseAppBackendJson,
} from "@dohc/security-contract/app-backend";
import {
  AppBackendRuntimeError,
  diagnosticOf,
  operationLimits,
  SQLITE_HARD_HEAP_LIMIT_BYTES,
} from "./protocol.js";
import {
  checkCursor,
  checkDigest,
  checkSqlQuery,
  DEFAULT_WORKER_MEMORY_BYTES,
  digest,
  newProposalId,
  openRequest,
  PersistentRuntimeError,
  reject,
  trustedPath,
  REPLAY_BATCH_BYTES,
  REPLAY_BATCH_EVENTS,
} from "./persistent-protocol.js";
import { assertReplayableSchema, authorizeMigration, verifyDatasetSchema } from "./migration.js";
import { replayThroughShadow } from "./replay.js";
import { createForeignKeyCheck } from "./foreign-key-check.js";
import { createKeyChangeCorrection } from "./key-changes.js";
import { DatasetChangeFactsError, decodeChangeset } from "./dataset-change-facts.js";
import { sqliteFilePath } from "./sqlite-path.js";
import { createMigrationPreviewReport, recoverColumn } from "./migration-preview-report.js";
import { acquireWorkerLease } from "./worker-ownership.js";
import { createSearchSidecar, searchSpec } from "./search-sidecar.js";
import { Worker } from "node:worker_threads";
import {
  armBudget,
  budgetMarkerName,
  BUDGET_STATE_SLOTS,
  CPU_BUDGET_MARKER_PREFIX,
  disarmBudget,
  memoryBudgetMarkerName,
  MEMORY_BUDGET_MARKER_PREFIX,
  processPeakMemoryBytes,
  sqliteEnforcesHardHeapLimit,
  watchBudget,
} from "./budget-watch.js";
import { databaseBytes, quote } from "./persistent-protocol.js";
import type {
  CpuBudgets,
  DatasetCursor,
  OpenRequest,
  OperationMetrics,
  PersistentCommand,
  PersistentResult,
  PersistentSqlParam,
  PersistentSqlResult,
  PersistentWorkerMessage,
} from "./persistent-protocol.js";

let db: DatabaseSync | undefined;
let config: OpenRequest;
let prior: DatabaseSync | undefined;
let committed: DatabaseSync | undefined;
let recovery: ReturnType<typeof recoverColumn> | undefined;
let cursor: DatasetCursor;
// Each approved table's columns in the order a changeset records them. The schema is fixed while the worker is open.
let columns: Record<string, string[]>;
let foreignKeys: ReturnType<typeof createForeignKeyCheck>;
// Whether every foreign key was checked at the current cursor.
let allKeysChecked = false;
let keyChanges: ReturnType<typeof createKeyChangeCorrection>;
let pending: { id: string; changesetSha256: string; changeset: Uint8Array } | undefined;
let sidecar: ReturnType<typeof createSearchSidecar> | undefined;
let transaction = false;
let queryOnly = false;
let cachedSource: string | undefined;
let busy = false;
let lease: { close(): void } | undefined;
const EMPTY_CHANGESET = new Uint8Array(0);
const EMPTY_CHANGESET_SHA256 = digest(EMPTY_CHANGESET);
const marker = "dohc_applied";
const markerSchema = `CREATE TABLE ${marker}(id INTEGER PRIMARY KEY CHECK(id=1), scope TEXT NOT NULL, revision INTEGER NOT NULL, digest TEXT NOT NULL)`;

const databaseOptions = {
  allowExtension: false,
  enableForeignKeyConstraints: true,
  enableDoubleQuotedStringLiterals: false,
};

/** The records without the running action's changes, which only its own connection sees. */
function committedRecords(): DatabaseSync {
  if (!committed) {
    committed = new DatabaseSync(sqliteFilePath(join(config.directory, "app.sqlite")), {
      ...databaseOptions,
      readOnly: true,
    });
    committed.exec("PRAGMA trusted_schema=OFF;");
  }
  return committed;
}
// The code of a commit that SQLite refuses over a deferred link.
const SQLITE_CONSTRAINT_FOREIGNKEY = 787;
// Exported by Node's SQLite binding but missing from the installed Node type declarations.
const changesetConstraint = (
  constants as typeof constants & { SQLITE_CHANGESET_CONSTRAINT: number }
).SQLITE_CHANGESET_CONSTRAINT;

function noLinks(path: string, mayNotExist = false): void {
  trustedPath(path);
  let current = resolve(path);
  if (mayNotExist) current = dirname(current);
  for (;;) {
    if (lstatSync(current).isSymbolicLink())
      reject("invalid_input", "A Collection's folder cannot contain symbolic links.");
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}
function rollback(): void {
  if (db) {
    db.setAuthorizer(null);
    if (db.isTransaction) db.exec("ROLLBACK");
    if (queryOnly) {
      db.exec("PRAGMA query_only=OFF");
      queryOnly = false;
    }
  }
  transaction = false;
  pending = undefined;
}
function requireIdle(): void {
  if (pending) reject("pending_operation", "Finalize or discard the prepared operation first.");
}
function expectCursor(expected: DatasetCursor): void {
  checkCursor(expected);
  if (expected.revision !== cursor.revision || expected.digest !== cursor.digest)
    reject("stale_revision", "The Collection changed. Try again.");
}
function nextCursor(next: DatasetCursor & { previousDigest: string }): void {
  checkCursor(next);
  checkDigest(next.previousDigest);
  if (next.revision !== cursor.revision + 1 || next.previousDigest !== cursor.digest)
    reject("stale_revision", "This change does not follow the Collection's latest change.");
}
let markerWrite: { db: DatabaseSync; statement: StatementSync } | undefined;
function writeMarker(next: DatasetCursor): void {
  if (markerWrite?.db !== db)
    markerWrite = {
      db: db!,
      statement: db!.prepare(`UPDATE ${marker} SET revision=?,digest=? WHERE id=1`),
    };
  markerWrite!.statement.run(next.revision, next.digest);
}

// App code runs on this thread and can block it inside SQLite, where no timer
// on this thread runs. A second thread watches the process's CPU time while a
// budgeted step runs. Past the budget it ends the worker, because node:sqlite
// cannot interrupt a statement, and leaves a marker that tells the host why. Waiting on the
// disk uses no CPU, so a slow disk never counts against a budget.
//
// The app's code (its schema text and SQL, an operation, a migration, and the
// replay of one journal event, which runs the app's indexes and generated
// columns) shares cpuBudgetMs across one command or one replayed event. A
// dataset check (a host step over every row, whose cost per row the app's
// schema sets) gets its own budget, scaled by the data it reads.
//
const budgetState = new BigInt64Array(new SharedArrayBuffer(BUDGET_STATE_SLOTS * 8));
const [APP_CODE, DATASET_CHECK] = [1n, 2n];
let workerMemoryLimitBytes = 0n;
const budgetWatchSource = `
const {workerData}=require("node:worker_threads");
const {readFileSync}=require("node:fs");
const {writeFile}=require("node:fs/promises");
const {join}=require("node:path");
const CPU_BUDGET_MARKER_PREFIX=${JSON.stringify(CPU_BUDGET_MARKER_PREFIX)};
const MEMORY_BUDGET_MARKER_PREFIX=${JSON.stringify(MEMORY_BUDGET_MARKER_PREFIX)};
const budgetMarkerName=(${budgetMarkerName.toString()});
const memoryBudgetMarkerName=(${memoryBudgetMarkerName.toString()});
const processPeakMemoryBytes=(${processPeakMemoryBytes.toString()});
(${watchBudget.toString()})(new BigInt64Array(workerData.state),()=>{const used=process.cpuUsage();return BigInt(used.user+used.system);},
  ()=>processPeakMemoryBytes(process.platform,()=>process.memoryUsage.rss(),()=>process.resourceUsage().maxRSS,()=>readFileSync("/proc/self/status","utf8")),
  (exceeded)=>writeFile(join(workerData.directory,exceeded.resource==="cpu"?budgetMarkerName(exceeded.kind,exceeded.budgetMs):memoryBudgetMarkerName(exceeded.limitBytes,exceeded.usedBytes)),"",{flag:"wx"}),()=>process.kill(process.pid,"SIGKILL"),50,250);`;
let budgetWatch: Worker | undefined;
let exiting = false;
process.on("exit", () => {
  exiting = true;
});
const cpuMicros = () => {
  const used = process.cpuUsage();
  return BigInt(used.user + used.system);
};
const peakMemoryBytes = () =>
  processPeakMemoryBytes(
    process.platform,
    () => process.memoryUsage.rss(),
    () => process.resourceUsage().maxRSS,
    () => readFileSync("/proc/self/status", "utf8"),
  );
function startBudgetWatch(): void {
  if (budgetWatch) return;
  budgetWatch = new Worker(budgetWatchSource, {
    eval: true,
    workerData: { state: budgetState.buffer, directory: config.directory },
  });
  budgetWatch.unref();
  // Without the watch, app code would run unbounded. End the worker instead.
  const lost = () => {
    if (!exiting) process.exit(70);
  };
  budgetWatch.on("error", lost);
  budgetWatch.on("exit", lost);
}
// CPU time the app's code used in this command or replayed event, in microseconds.
let appCharged = 0n;
function budgeted<T>(kind: bigint, budget: bigint, run: () => T): T {
  startBudgetWatch();
  // A dataset check may report nothing until it ends, so every report during it names its budget.
  if (kind === DATASET_CHECK) {
    checkBudgetMs = Number(budget / 1000n);
    progress(step);
  }
  const start = cpuMicros();
  const clock = {
    start,
    budget,
    section: armBudget(
      budgetState,
      kind,
      start - (kind === APP_CODE ? appCharged : 0n),
      budget,
      workerMemoryLimitBytes,
    ),
  };
  if (kind === APP_CODE) appClock = clock;
  const disarm = () => {
    const end = endSection(clock.section);
    if (kind === APP_CODE) {
      appCharged += end - clock.start;
      appClock = undefined;
    } else {
      checkBudgetMs = undefined;
      progress(step);
    }
  };
  let result: T;
  try {
    result = run();
  } catch (error) {
    disarm();
    throw error;
  }
  if (result instanceof Promise) return result.finally(disarm) as T;
  disarm();
  return result;
}
// The armed app-code step, which host work inside it, such as building a search index, pauses.
let appClock: { start: bigint; budget: bigint; section: bigint } | undefined;
function endSection(section: bigint): bigint {
  const end = cpuMicros();
  // Check completed work too: the watch may not have polled before this step ended.
  if (
    !disarmBudget(budgetState, section, end, workerMemoryLimitBytes > 0n ? peakMemoryBytes() : 0n)
  )
    for (;;) Atomics.wait(budgetState, 0, Atomics.load(budgetState, 0));
  return end;
}
/** Runs host work as a dataset check, with the app's code budget paused around it. */
function outsideAppCode<T>(bytes: number, run: () => T): T {
  const paused = appClock;
  const previous = step;
  if (paused) {
    appCharged += endSection(paused.section) - paused.start;
    appClock = undefined;
  }
  try {
    return datasetCheck(bytes, run);
  } finally {
    progress(previous);
    if (paused) {
      paused.start = cpuMicros();
      paused.section = armBudget(
        budgetState,
        APP_CODE,
        paused.start - appCharged,
        paused.budget,
        workerMemoryLimitBytes,
      );
      appClock = paused;
    }
  }
}
const budgets: CpuBudgets = {
  appCode: (run) => budgeted(APP_CODE, BigInt(config.limits.cpuBudgetMs) * 1000n, run),
  datasetCheck: (bytes, run) =>
    budgeted(
      DATASET_CHECK,
      BigInt(
        config.limits.datasetCheckCpuMs +
          Math.ceil((config.limits.datasetCheckCpuMsPerMiB * bytes) / 2 ** 20),
      ) * 1000n,
      run,
    ),
};
const { appCode, datasetCheck } = budgets;
// A changeset alone cannot expose an identical delete and reinsert. Conversely
// the authorizer alone does not see every implicit delete. Require both.
function updatesOnly(changeset: Uint8Array): boolean {
  try {
    for (const row of decodeChangeset(changeset)) if (row.operation !== "update") return false;
    return changeset.byteLength > 0;
  } catch (error) {
    if (error instanceof DatasetChangeFactsError) return false;
    throw error;
  }
}

/** Whether every foreign key holds after these events, reading only the rows they changed where that settles it. */
const foreignKeysHoldAfter = (events: readonly Uint8Array[]) =>
  datasetCheck(databaseBytes(db!), () =>
    allKeysChecked ? foreignKeys.holdsAfter(events) : foreignKeys.scan(),
  );

/** Whether every index matches its table. Accepted records can stop meeting a CHECK, such as one that reads the time. */
function indexesHold(): boolean {
  db!.exec("PRAGMA ignore_check_constraints=ON");
  try {
    return datasetCheck(
      databaseBytes(db!),
      () => db!.prepare("PRAGMA integrity_check(1)").get()!.integrity_check === "ok",
    );
  } finally {
    db!.exec("PRAGMA ignore_check_constraints=OFF");
  }
}

function initialize(input: OpenRequest): DatasetCursor {
  if (db) reject("invalid_state", "The worker is already open.");
  config = openRequest({
    ...input,
    databaseBytes: input.limits.databaseBytes,
    limits: Object.fromEntries(
      Object.entries(input.limits).filter(([key]) => key !== "databaseBytes"),
    ),
  });
  appCode(() => assertReplayableSchema(config.schemaSql));
  progress("claiming this Collection's folder");
  if (config.ownership) lease = acquireWorkerLease(config.directory, config.ownership);
  noLinks(config.directory);
  if (!statSync(config.directory).isDirectory())
    reject("invalid_input", "dohc cannot open this Collection's folder.");
  const path = join(config.directory, "app.sqlite");
  if (config.checkpointPath) {
    progress("copying the saved records");
    noLinks(config.checkpointPath);
    const info = statSync(config.checkpointPath);
    if (!info.isFile() || info.size < 100 || info.size > config.limits.databaseBytes)
      reject("invalid_checkpoint", "This Collection's saved records are damaged.");
    copyFileSync(config.checkpointPath, path, fsConstants.COPYFILE_EXCL);
  } else {
    closeSync(openSync(path, "wx", 0o600));
  }
  progress("opening the records");
  db = new DatabaseSync(sqliteFilePath(path), databaseOptions);
  // Disposable worker projection: the host journal holds authoritative durability, and snapshots checkpoint before copying.
  // Synchronous goes off first, or the change to WAL waits for the disk.
  db.exec(
    `PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA hard_heap_limit=${SQLITE_HARD_HEAP_LIMIT_BYTES}; PRAGMA busy_timeout=0; PRAGMA synchronous=OFF; PRAGMA journal_mode=WAL;`,
  );
  const compileOptions = db
    .prepare("PRAGMA compile_options")
    .all()
    .map((row) => String(row.compile_options));
  workerMemoryLimitBytes = sqliteEnforcesHardHeapLimit(compileOptions)
    ? 0n
    : BigInt(DEFAULT_WORKER_MEMORY_BYTES);
  const pageSize = Number(db.prepare("PRAGMA page_size").get()!.page_size);
  db.exec(`PRAGMA max_page_count=${Math.floor(config.limits.databaseBytes / pageSize)}`);
  if (!config.checkpointPath) {
    progress("creating the tables");
    authorize(db, { tables: config.tables }, { initializing: true });
    appCode(() => db!.exec(config.schemaSql));
    db.setAuthorizer(null);
  }
  progress("checking the tables");
  // The integrity check rereads pages the small page cache dropped, which is slow on Windows. Map the
  // whole file for just this check: mapped pages use no SQLite heap. They do count toward peak RSS,
  // so skip this where RSS is the limit. SQLite ignores the unmap while a statement is open.
  const mapped = workerMemoryLimitBytes === 0n;
  if (mapped) db.exec(`PRAGMA mmap_size=${config.limits.databaseBytes}`);
  verifyDatasetSchema(
    db,
    config.schemaSql,
    config.tables,
    config.limits,
    !config.checkpointPath,
    budgets,
  );
  if (mapped) db.exec("PRAGMA mmap_size=0");
  progress("recording the latest change");
  const existing = db.prepare("SELECT sql FROM sqlite_schema WHERE name=?").get(marker);
  if (existing) {
    if (existing.sql !== markerSchema)
      reject("invalid_checkpoint", "This Collection's saved records are damaged.");
    const rows = db.prepare(`SELECT scope,revision,digest FROM ${marker}`).all();
    if (
      rows.length !== 1 ||
      rows[0].scope !== JSON.stringify(config.scope) ||
      rows[0].revision !== config.cursor.revision ||
      rows[0].digest !== config.cursor.digest
    )
      reject("invalid_checkpoint", "This Collection's saved records do not match its history.");
  } else {
    if (config.requireCheckpointCursor)
      reject(
        "invalid_checkpoint",
        "This Collection's saved records do not record their place in history.",
      );
    db.exec(markerSchema);
    db.prepare(`INSERT INTO ${marker} VALUES(1,?,?,?)`).run(
      JSON.stringify(config.scope),
      config.cursor.revision,
      config.cursor.digest,
    );
  }
  if (config.fieldRecovery) {
    const saved = config.fieldRecovery;
    noLinks(saved.path);
    const info = statSync(saved.path);
    if (!info.isFile() || info.size < 100 || info.size > config.limits.databaseBytes)
      reject("invalid_checkpoint", "This list's saved records are damaged.");
    prior = new DatabaseSync(sqliteFilePath(saved.path), { ...databaseOptions, readOnly: true });
    prior.exec("PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY;");
    verifyDatasetSchema(prior, saved.schemaSql, config.tables, config.limits, false, budgets);
    const scope = { ...config.scope, approvedRevisionHash: saved.approvedRevisionHash };
    if (
      prior.prepare("SELECT sql FROM sqlite_schema WHERE name=?").get(marker)?.sql !==
        markerSchema ||
      !prior
        .prepare(`SELECT 1 FROM ${marker} WHERE scope=? AND revision=? AND digest=?`)
        .get(JSON.stringify(scope), saved.cursor.revision, saved.cursor.digest)
    )
      reject("invalid_checkpoint", "The earlier records do not match this list's history.");
    progress("checking the removed field");
    const before = prior,
      current = db;
    recovery = datasetCheck(databaseBytes(before) + databaseBytes(current), () =>
      recoverColumn(before, current, config.tables[0]!, saved.column, () => progress(step)),
    );
  }
  // table_info leaves out generated columns, as sessions do.
  const opened = db;
  columns = Object.fromEntries(
    config.tables.map((table) => [
      table,
      opened
        .prepare(`PRAGMA table_info(${quote(table)})`)
        .all()
        .map((column) => String(column.name)),
    ]),
  );
  foreignKeys = createForeignKeyCheck(opened, config.tables, columns);
  allKeysChecked = true;
  keyChanges = createKeyChangeCorrection(opened, config.tables, columns);
  cursor = { ...config.cursor };
  sidecar = createSearchSidecar({
    directory: config.directory,
    appPath: path,
    spec: searchSpec(db, config.tables),
    databaseBytes: config.limits.databaseBytes,
    progress,
  });
  return cursor;
}

/** Returns the change as applied. */
function applyEvent(
  event: Extract<PersistentCommand, { kind: "apply" }>["input"],
  triggersDropped: boolean,
): Uint8Array {
  if (!db) reject("invalid_state", "The worker is not open.");
  if (!batching) progress("reapplying a saved change");
  // Each event passed the app's CPU budget when it was prepared, so each gets the whole budget again.
  appCharged = 0n;
  nextCursor(event);
  const { changeset: saved, changesetSha256 } = event;
  if (
    !(saved instanceof Uint8Array) ||
    saved.byteLength > config.limits.databaseBytes ||
    digest(saved) !== changesetSha256
  )
    reject("invalid_input", "Invalid saved change.");
  // History can hold key changes saved before prepare corrected them.
  const changeset = keyChanges.needed
    ? datasetCheck(databaseBytes(db) + saved.byteLength, () => keyChanges.correct(saved, () => db!))
    : saved;
  const recordedHolds = () =>
    changeset === saved ||
    datasetCheck(databaseBytes(db!) + saved.byteLength, () => keyChanges.holds(saved, db!));
  if (recovery) datasetCheck(changeset.byteLength, () => recovery!.check(changeset));
  const triggers = triggersDropped
    ? []
    : db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger'").all();
  let constraintConflict = false,
    forbidden = false;
  // The changeset already contains trigger and foreign-key actions from the writer.
  // Recovery copies durable host events into a disposable worker, never into the authority store.
  db.exec("PRAGMA foreign_keys=OFF; PRAGMA ignore_check_constraints=ON");
  try {
    db.exec("BEGIN IMMEDIATE");
    transaction = true;
    for (const trigger of triggers) db.exec(`DROP TRIGGER ${quote(String(trigger.name))}`);
    // Applying runs the app's indexes and generated columns.
    const applied =
      changeset.byteLength === 0 ||
      appCode(() =>
        db!.applyChangeset(changeset, {
          filter: (table) => {
            const allowed = config.tables.includes(table);
            if (!allowed) forbidden = true;
            return allowed;
          },
          onConflict: (kind) => {
            constraintConflict = kind === changesetConstraint;
            return constants.SQLITE_CHANGESET_ABORT;
          },
        }),
      );
    if (
      !applied ||
      forbidden ||
      !recordedHolds() ||
      (!batching && !foreignKeysHoldAfter([changeset]))
    )
      reject("invalid_changeset", "dohc cannot apply this saved change to the Collection.");
    for (const trigger of triggers) db.exec(String(trigger.sql));
    writeMarker(event);
    db.exec("COMMIT");
    transaction = false;
    if (!batching) allKeysChecked = true;
    sidecar!.record(changeset);
    cursor = { revision: event.revision, digest: event.digest };
    return changeset;
  } catch (error) {
    rollback();
    if (!constraintConflict || forbidden) throw error;
    replayThroughShadow(
      db,
      {
        directory: config.directory,
        tables: config.tables,
        changeset,
        databaseBytes: config.limits.databaseBytes,
        checkForeignKeys: !batching,
      },
      () => {
        if (!recordedHolds())
          reject("invalid_changeset", "dohc cannot apply this saved change to the Collection.");
        writeMarker(event);
      },
      { progress, datasetCheck },
    );
    // The replay rewrote whole tables. On its own it checked every key; a batch does that at its end.
    allKeysChecked = !batching;
    sidecar!.record(changeset);
    cursor = { revision: event.revision, digest: event.digest };
    return changeset;
  } finally {
    db.exec("PRAGMA foreign_keys=ON; PRAGMA ignore_check_constraints=OFF");
  }
}

function closeWorker() {
  sidecar?.close();
  sidecar = undefined;
  prior?.close();
  prior = undefined;
  recovery = undefined;
  committed?.close();
  committed = undefined;
  db?.setAuthorizer(null);
  db?.close();
  db = undefined;
  lease?.close();
  lease = undefined;
}

async function handle(command: PersistentCommand): Promise<PersistentResult> {
  if (command.kind === "open") return initialize(command.input);
  if (!db) reject("invalid_state", "The worker is not open.");
  if (command.kind === "close") {
    progress("closing the records");
    rollback();
    closeWorker();
    return null;
  }
  if (command.kind === "discard") {
    if (!pending || pending.id !== command.proposalId)
      reject("invalid_state", "Unknown prepared operation.");
    rollback();
    return null;
  }
  if (command.kind === "finalize") {
    if (!pending || pending.id !== command.input.proposalId)
      reject("invalid_state", "Unknown prepared operation.");
    nextCursor(command.input);
    if (command.input.changesetSha256 !== pending.changesetSha256)
      reject("invalid_input", "The saved change differs from the prepared one.");
    progress("saving the change");
    const { changeset } = pending;
    writeMarker(command.input);
    try {
      db.exec("COMMIT");
    } catch (error) {
      if ((error as { errcode?: unknown }).errcode !== SQLITE_CONSTRAINT_FOREIGNKEY) throw error;
      // SQLite counts some deferred links as broken when they hold, such as a row's link to itself between columns of
      // different types. Prepare checked every link and History has the change, so apply it as every copy does.
      rollback();
      applyEvent({ ...command.input, changeset }, false);
      return cursor;
    }
    transaction = false;
    sidecar!.record(changeset);
    pending = undefined;
    cursor = { revision: command.input.revision, digest: command.input.digest };
    return cursor;
  }
  requireIdle();
  if (command.kind === "applyBatch") {
    if (
      !Array.isArray(command.input) ||
      !command.input.length ||
      command.input.length > REPLAY_BATCH_EVENTS
    )
      reject("invalid_input", "Invalid replay batch size.");
    let bytes = 0;
    for (const event of command.input)
      if (
        !(event.changeset instanceof Uint8Array) ||
        (bytes += event.changeset.byteLength) > REPLAY_BATCH_BYTES
      )
        reject("invalid_input", "Invalid replay batch bytes.");
    if (
      command.chunkMs !== undefined &&
      (!Number.isSafeInteger(command.chunkMs) || command.chunkMs < 0 || command.chunkMs > 60_000)
    )
      reject("invalid_input", "Invalid replay chunk duration.");
    const started = performance.now();
    // Drop triggers once per batch rather than per event. A failed applyBatch
    // closes this disposable worker, and every successful prefix restores them
    // before foreign-key verification or returning.
    const triggers = db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger'").all();
    if (triggers.length) {
      db.exec("BEGIN IMMEDIATE");
      transaction = true;
      for (const trigger of triggers) db.exec(`DROP TRIGGER ${quote(String(trigger.name))}`);
      db.exec("COMMIT");
      transaction = false;
    }
    // Each event commits its rows and cursor. Return a complete prefix before
    // costly replay consumes the command cap, so the supervisor can save it.
    const applied: Uint8Array[] = [];
    for (const [index, event] of command.input.entries()) {
      progress(`reapplying saved change ${index + 1} of ${command.input.length}`);
      applied.push(applyEvent(event, true));
      if (command.chunkMs !== undefined && performance.now() - started >= command.chunkMs) break;
    }
    if (triggers.length) {
      db.exec("BEGIN IMMEDIATE");
      transaction = true;
      for (const trigger of triggers) db.exec(String(trigger.sql));
      db.exec("COMMIT");
      transaction = false;
    }
    // Only the batch's final state is ever served or copied, and a failed batch
    // closes this disposable copy, so one foreign-key check covers every event.
    progress("checking foreign keys after reapplying changes");
    if (!foreignKeysHoldAfter(applied))
      reject("invalid_changeset", "The saved changes break a foreign key between records.");
    allKeysChecked = true;
    return { ...cursor };
  }
  if (command.kind === "prepare") {
    progress("running the Collection action");
    expectCursor(command.expected);
    const source = command.guest.source ?? cachedSource;
    if (source === undefined) reject("invalid_input", "Missing operation source.");
    cachedSource = source;
    const readOnly = command.guest.readOnly;
    if (readOnly) {
      db.exec("BEGIN");
      queryOnly = true;
      db.exec("PRAGMA query_only=ON");
    } else {
      db.exec("BEGIN IMMEDIATE");
    }
    transaction = true;
    const session = readOnly ? undefined : db.createSession();
    const limits = operationLimits(config.limits, command.profile);
    let resultJson: string,
      attachedFileIds: string[],
      changeset: Uint8Array = EMPTY_CHANGESET,
      metrics: OperationMetrics | undefined,
      updateOnly = false,
      typeRefused = false;
    try {
      if (command.guest.tables.some((table) => !config.tables.includes(table)))
        reject("invalid_input", "Operation tables exceed Collection access.");
      ({ resultJson, attachedFileIds, metrics } = await appCode(async () => {
        const evaluated = await evaluate(
          db!,
          { ...command.guest, source, limits },
          {
            persistentConnection: true,
            schemaTables: config.tables,
            generatedBoardRead: command.generatedBoardRead,
            search: (args, tables, paused) =>
              sidecar!.search(args, tables, cursor, outsideAppCode, paused),
          },
        );
        const validated = parseAppBackendJson(
          JSON.parse(evaluated.resultJson),
          limits.resultBytes,
          command.profile,
        );
        typeRefused = evaluated.typeRefused;
        updateOnly = evaluated.updateOnly;
        return {
          // The checked copy has the guest's keys and values, so its JSON is the guest's,
          // unless the guest escaped a character differently.
          resultJson: evaluated.resultJson.includes("\\u")
            ? JSON.stringify(validated)
            : evaluated.resultJson,
          attachedFileIds: evaluated.attachedFileIds,
          metrics: evaluated.metrics,
        };
      }));
      db.setAuthorizer(null);
      if (session) changeset = session.changeset();
    } finally {
      session?.close();
    }
    if (!db.isTransaction) reject("invalid_changeset", "The prepared operation transaction ended.");
    let changesetSha256 = EMPTY_CHANGESET_SHA256;
    let proposalId: string;
    if (readOnly) {
      if (attachedFileIds.length)
        reject("invalid_state", "A Collection action that only reads tried to change records.");
      proposalId = newProposalId(false);
      rollback();
    } else {
      if (typeRefused) {
        // REPLACE can remove index entries before a STRICT table refuses a value's type, and SQLite 3.53.0 doesn't always
        // put them back. An action that caught the error would save the damage.
        progress("checking the action's indexes");
        if (!indexesHold())
          throw new AppBackendRuntimeError({
            code: "invalid_input",
            message: "This action tried to save a value of the wrong type. Nothing was saved.",
          });
      }
      if (keyChanges.needed)
        changeset = datasetCheck(databaseBytes(db) + changeset.byteLength, () =>
          keyChanges.correct(changeset, committedRecords),
        );
      progress("checking the action's foreign keys");
      if (!foreignKeysHoldAfter([changeset]))
        throw new AppBackendRuntimeError({
          code: "relation_conflict",
          message:
            "This change would leave a record linked to one that doesn't exist. Nothing was saved.",
        });
      if (changeset.byteLength > config.limits.databaseBytes)
        throw new AppBackendLimitError(
          appBackendLimit(
            "Collection change",
            config.limits.databaseBytes,
            changeset.byteLength,
            "bytes",
          ),
        );
      changesetSha256 = digest(changeset);
      proposalId = newProposalId(
        updateOnly && datasetCheck(changeset.byteLength, () => updatesOnly(changeset)),
      );
      pending = { id: proposalId, changesetSha256, changeset };
    }
    return {
      proposalId,
      readOnly,
      resultJson,
      changeset,
      changesetSha256,
      attachedFileIds,
      ...(metrics ? { metrics } : {}),
      columns,
    };
  }
  if (command.kind === "querySql") {
    progress("running the Collection SQL query");
    expectCursor(command.input.expected);
    const {
      sql: rawSql,
      params,
      explain,
      maxRows,
      maxBytes,
    } = checkSqlQuery(command.input, config.limits.sourceBytes);
    const tokens = hasStatement(rawSql) ? sqlTokens(rawSql) : [];
    if (!tokens.length) reject("invalid_input", "SQL query is empty.");
    const semicolon = tokens.findIndex((token) => !token.quoted && token.value === ";");
    if (semicolon !== -1 && semicolon < tokens.length - 1)
      reject("invalid_input", "Run one SQL statement at a time.");
    if (!tokens[0]!.quoted && tokens[0]!.value === "explain")
      reject("invalid_input", "Pass explain: true instead of writing EXPLAIN in the SQL.");
    const sql = explain ? `EXPLAIN QUERY PLAN ${rawSql}` : rawSql;
    const started = performance.now();
    db.exec("BEGIN");
    transaction = true;
    try {
      authorize(db, { tables: config.tables, readOnly: true }, { persistentConnection: true });
      const activeDb = db;
      return appCode((): PersistentSqlResult => {
        try {
          const statement = activeDb.prepare(sql);
          statement.setReturnArrays(true);
          statement.setReadBigInts(true);
          const resultColumns = statement.columns().map((column) => column.name);
          if (resultColumns.length > 1024)
            reject(
              "invalid_input",
              `The query returns ${resultColumns.length} columns; the limit is 1024 columns.`,
            );
          const longName = resultColumns.find((name) => name.length > 1024);
          if (longName !== undefined)
            reject(
              "invalid_input",
              `A column name is ${longName.length} characters; the limit is 1024 characters. Name it with AS.`,
            );
          const rows: PersistentSqlParam[][] = [];
          let bytes = 2,
            truncated = false;
          for (const rawRow of statement.iterate(...params)) {
            if (rows.length >= maxRows) {
              truncated = true;
              break;
            }
            const row = (rawRow as unknown as unknown[]).map((value): PersistentSqlParam =>
              typeof value === "bigint"
                ? Number.isSafeInteger(Number(value))
                  ? Number(value)
                  : String(value)
                : value instanceof Uint8Array
                  ? `<${value.byteLength} bytes>`
                  : value === null ||
                      typeof value === "string" ||
                      (typeof value === "number" && Number.isFinite(value))
                    ? value
                    : String(value),
            );
            const nextBytes =
              bytes + Buffer.byteLength(JSON.stringify(row)) + (rows.length ? 1 : 0);
            if (nextBytes > maxBytes) {
              truncated = true;
              break;
            }
            bytes = nextBytes;
            rows.push(row);
          }
          return {
            columns: resultColumns,
            rows,
            truncated,
            durationMs: Math.max(0, Math.round(performance.now() - started)),
            revision: cursor.revision,
            explain,
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : "SQL query failed.";
          if (/not authorized|prohibited/i.test(message))
            reject(
              "not_authorized",
              "Only read-only SELECT queries against this Collection's approved tables are allowed.",
            );
          reject("invalid_input", message.slice(0, 1024));
        }
      });
    } finally {
      rollback();
    }
  }
  if (command.kind === "apply") {
    applyEvent(command.input, false);
    return cursor;
  }
  if (command.kind === "migrateCheckpoint") {
    progress("copying the Collection for the change");
    noLinks(command.input.path, true);
    if (command.input.reportPath) noLinks(command.input.reportPath, true);
    const copyPath = join(config.directory, "migration.sqlite");
    let copy: DatabaseSync | undefined,
      outputReserved = false,
      reportCreated = false,
      succeeded = false;
    try {
      closeSync(openSync(copyPath, "wx", 0o600));
      if (!recovery) db.prepare("VACUUM INTO ?").run(sqliteFilePath(copyPath));
      copy = new DatabaseSync(sqliteFilePath(copyPath), databaseOptions);
      // Pure conversion helpers exist only in the disposable migration copy, never in app execution or the saved schema.
      copy.function("dohc_migration_number", { deterministic: true }, (value, group, decimal) =>
        typeof value === "string" && typeof group === "string" && typeof decimal === "string"
          ? migratedDatasetNumber(value, { group, decimal })
          : null,
      );
      copy.function("dohc_migration_number_text", { deterministic: true }, (value) =>
        typeof value === "number" ? datasetNumberText(value) : null,
      );
      copy.exec(
        "PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA foreign_keys=OFF;",
      );
      const pageSize = Number(copy.prepare("PRAGMA page_size").get()!.page_size);
      copy.exec(`PRAGMA max_page_count=${Math.floor(config.limits.databaseBytes / pageSize)}`);
      progress("running the Collection change");
      const migrationCopy = copy;
      if (recovery) {
        if (command.input.schemaSql !== config.fieldRecovery?.schemaSql)
          reject("invalid_input", "The saved field no longer matches this review.");
        copy.exec("BEGIN IMMEDIATE");
        authorize(copy, { tables: config.tables }, { initializing: true });
        appCode(() => migrationCopy.exec(command.input.schemaSql));
        copy.setAuthorizer(null);
        progress("restoring saved field values");
        datasetCheck(databaseBytes(db) + databaseBytes(prior!), () =>
          recovery!.populate(migrationCopy),
        );
      } else {
        copy.exec(`BEGIN IMMEDIATE; DROP TABLE ${marker}`);
        authorizeMigration(copy, [...new Set([...config.tables, ...command.input.tables])]);
        appCode(() => migrationCopy.exec(command.input.migrationSql));
        copy.setAuthorizer(null);
      }
      if (copy.prepare("SELECT 1 FROM sqlite_schema WHERE name=?").get(marker))
        reject(
          "invalid_checkpoint",
          "This Collection change tried to add a table dohc keeps for itself.",
        );
      progress("checking the changed tables");
      verifyDatasetSchema(
        copy,
        command.input.schemaSql,
        command.input.tables,
        config.limits,
        command.input.schemaSql !== config.schemaSql,
        budgets,
      );
      progress("saving the changed copy");
      copy.exec("COMMIT");
      const previewing = "writing the migration preview";
      if (command.input.reportPath) progress(previewing);
      // Reading every row computes the app's virtual generated columns.
      const { reportPath } = command.input,
        before = db,
        after = copy;
      const report = reportPath
        ? datasetCheck(databaseBytes(before) + databaseBytes(after), () =>
            createMigrationPreviewReport({
              before,
              after,
              beforeTables: config.tables,
              afterTables: command.input.tables,
              path: reportPath,
              maxBytes: config.limits.databaseBytes,
              heartbeat: () => progress(previewing),
            }),
          )
        : undefined;
      reportCreated = Boolean(report);
      progress("saving the changed records");
      closeSync(openSync(command.input.path, "wx", 0o600));
      outputReserved = true;
      copy.prepare("VACUUM INTO ?").run(sqliteFilePath(command.input.path));
      succeeded = true;
      return { path: command.input.path, cursor: { ...cursor }, ...(report ? { report } : {}) };
    } finally {
      if (copy) {
        copy.setAuthorizer(null);
        copy.close();
      }
      for (const path of [
        copyPath,
        copyPath + "-journal",
        ...(outputReserved && !succeeded ? [command.input.path] : []),
        ...(!succeeded && reportCreated && command.input.reportPath
          ? [command.input.reportPath]
          : []),
      ]) {
        try {
          unlinkSync(path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
    }
  }
  noLinks(command.path, true);
  // This connection and its IPC lane are idle and exclusive until the copy completes.
  progress("saving the records");
  const checkpoint = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").all()[0]!;
  if (checkpoint.busy !== 0 || checkpoint.log !== 0 || checkpoint.checkpointed !== 0)
    reject(
      "invalid_checkpoint",
      "dohc could not finish saving this Collection's records. Try again.",
    );
  progress("copying the saved records");
  copyFileSync(join(config.directory, "app.sqlite"), command.path, fsConstants.COPYFILE_EXCL);
  return { path: command.path, cursor: { ...cursor } };
}

const parentPort = (
  process as unknown as {
    parentPort?: {
      on(
        event: "message",
        callback: (event: { data: { id: number; command: PersistentCommand } }) => void,
      ): void;
      postMessage(message: PersistentWorkerMessage): void;
    };
  }
).parentPort;
const send = (reply: PersistentWorkerMessage) =>
  parentPort ? parentPort.postMessage(reply) : process.send!(reply);
let activeId: number | undefined;
let batching = false;
let step = "";
let sent = { step: "", budget: undefined as number | undefined, atMs: 0 };
// The CPU budget of the dataset check running now. The host lets its step stay quiet long enough to use it.
let checkBudgetMs: number | undefined;
// Reports the step this command starts, so the host can tell slow work from a stopped worker.
// A step repeated within 100 ms of its last report, such as a copy's heartbeat, is not sent again.
function progress(next: string): void {
  step = next;
  if (activeId === undefined) return;
  const atMs = performance.now();
  if (next === sent.step && checkBudgetMs === sent.budget && atMs - sent.atMs < 100) return;
  sent = { step: next, budget: checkBudgetMs, atMs };
  send({
    id: activeId,
    progress: next,
    ...(checkBudgetMs === undefined ? {} : { cpuBudgetMs: checkBudgetMs }),
  });
}
async function receive(message: { id: number; command: PersistentCommand }): Promise<void> {
  if (busy) {
    send({
      id: message.id,
      ok: false,
      code: "busy",
      error: "dohc is still working on this Collection. Try again in a moment.",
    });
    return;
  }
  busy = true;
  activeId = message.id;
  sent = { step: "", budget: undefined, atMs: 0 };
  batching = message.command.kind === "applyBatch";
  // Each command gets the whole budget. Every step disarmed itself before
  // this command replies, so the watch cannot end the worker after the reply.
  appCharged = 0n;
  try {
    const result = await handle(message.command);
    send({ id: message.id, ok: true, result });
    // A prepared write restores after its finalize, so the restore never delays saving it.
    if (!pending) restoreIdleQuickJS();
  } catch (error) {
    // An invalid command must not silently discard an already prepared operation.
    if ((transaction || queryOnly) && !pending) rollback();
    if (message.command.kind === "open" || message.command.kind === "applyBatch") {
      closeWorker();
    }
    const diagnostic = diagnosticOf(error);
    send({
      id: message.id,
      ok: false,
      error:
        error instanceof Error ? error.message.slice(0, 1024) : "The Collection action failed.",
      code: error instanceof PersistentRuntimeError ? error.code : "operation_failed",
      ...(error instanceof AppBackendRuntimeError
        ? { refusal: error.refusal }
        : error instanceof AppBackendLimitError
          ? { refusal: { code: "resource_limit", message: error.message } }
          : {}),
      ...(diagnostic === undefined ? {} : { diagnostic }),
    });
  } finally {
    busy = false;
    activeId = undefined;
    batching = false;
  }
}
if (parentPort) parentPort.on("message", ({ data }) => void receive(data));
else {
  process.on(
    "message",
    (message) => void receive(message as { id: number; command: PersistentCommand }),
  );
  process.on("disconnect", () => {
    try {
      rollback();
      closeWorker();
    } finally {
      process.exit(0);
    }
  });
}
send({ ready: true });
