import * as ownership from "./worker-ownership.ts";
import { transactions } from "./transaction.test-helper";
import { createHash } from "node:crypto";
import { privateFolder } from "./private-folder.test-helper";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { createDatasetJournal, type DatasetCursor, type DatasetJournal } from "./journal.ts";
import {
  createDatasetSupervisor,
  DatasetStorageFullError,
  type DatasetInvocation,
  type DatasetInvocationBatch,
  type DatasetMigration,
  type DatasetSupervisorOptions,
} from "./supervisor.ts";
import { DEFAULT_LIMITS, type AppRuntimeLauncher } from "./protocol.ts";
import { sqliteEnforcesHardHeapLimit } from "./budget-watch.ts";

// These waits cover one worker command at the product deadline plus durable journal writes around it.
const workerWait = { timeout: 2 * DEFAULT_LIMITS.deadlineMs };
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const schemaSql = "CREATE TABLE items(id TEXT PRIMARY KEY NOT NULL,value TEXT NOT NULL);";
let emptyCheckpoint: Buffer | undefined;
const source = `globalThis.operations = { run(ctx,input) {
  if(input.refuse) ctx.refuse('full','No spaces remain.');
  if(input.id) ctx.db.execute('INSERT INTO items VALUES(?,?)',[input.id,input.value]);
  if(input.file) ctx.files.attach(input.file);
  return ctx.db.query('SELECT * FROM items ORDER BY id');
}}`;

async function fixture(
  options: {
    transform?: (journal: DatasetJournal) => DatasetJournal;
    launch?: AppRuntimeLauncher;
    maxWorkers?: number;
    schemaSql?: string;
    source?: string;
    tables?: string[];
    maintenanceStorage?: DatasetSupervisorOptions["maintenanceStorage"];
    nowMs?: () => number;
    materializationEvents?: number;
    idleMs?: number;
    keepWarm?: DatasetSupervisorOptions["keepWarm"];
    queueMs?: number;
    onMaintenanceError?: DatasetSupervisorOptions["onMaintenanceError"];
    workerRoot?: string;
    accountOf?: DatasetSupervisorOptions["accountOf"];
    replayCacheMs?: number;
  } = {},
  runtime = { createDatasetJournal, createDatasetSupervisor },
) {
  const approvedSchema = options.schemaSql ?? schemaSql,
    approvedSource = options.source ?? source;
  const directory = await mkdtemp(join(tmpdir(), "dohc-supervisor-"));
  let seedCheckpoint = approvedSchema === schemaSql ? emptyCheckpoint : undefined;
  if (!seedCheckpoint) {
    const seed = new DatabaseSync(join(directory, "seed.sqlite"));
    try {
      seed.exec(approvedSchema);
    } finally {
      seed.close();
    }
    seedCheckpoint = await readFile(join(directory, "seed.sqlite"));
    if (approvedSchema === schemaSql) emptyCheckpoint = seedCheckpoint;
  }
  const checkpoint = seedCheckpoint;
  const db = new DatabaseSync(join(directory, "authority.sqlite"));
  db.exec(
    "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE; CREATE TABLE grants(allowed INTEGER); INSERT INTO grants VALUES(1); CREATE TABLE files(attached INTEGER); INSERT INTO files VALUES(0); COMMIT;",
  );
  const transaction = transactions(db);
  const journal = runtime.createDatasetJournal({ db, transaction });
  const scope = { workspaceId: "workspace", datasetId: "dataset" };
  const authorize = () => {
    if (db.prepare("SELECT allowed FROM grants").get()!.allowed !== 1) throw Error("denied");
  };
  function initialize(datasetId = scope.datasetId, workspaceId = scope.workspaceId) {
    journal.initialize({
      scope: { workspaceId, datasetId },
      hostEpoch: "host",
      approvedRevisionHash: hash("approved"),
      source: approvedSource,
      schemaSql: approvedSchema,
      definitionJson: "{}",
      checkpoint,
      authorize,
    });
  }
  initialize();
  const supervisor = await runtime.createDatasetSupervisor({
    journal: options.transform?.(journal) ?? journal,
    directory: privateFolder(options.workerRoot ?? join(directory, "workers")),
    runtime: { launch: options.launch },
    maxWorkers: options.maxWorkers,
    maintenanceStorage: options.maintenanceStorage,
    nowMs: options.nowMs,
    materializationEvents: options.materializationEvents,
    idleMs: options.idleMs,
    keepWarm: options.keepWarm,
    queueMs: options.queueMs,
    onMaintenanceError: options.onMaintenanceError,
    accountOf: options.accountOf,
    replayCacheMs: options.replayCacheMs,
  });
  cleanups.push(async () => {
    await supervisor.close();
    db.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
  });
  function invoke(
    input: DatasetInvocation["input"] = {},
    overrides: Partial<DatasetInvocation> = {},
    target = supervisor,
  ) {
    return target.invoke({
      scope,
      tables: options.tables ?? ["items"],
      operation: "run",
      caller: { kind: "owner" },
      callerKey: "owner",
      input,
      idempotencyKey: "retry",
      payloadSha256: hash(JSON.stringify(input)),
      readOnly: false,
      authorize,
      ...overrides,
    });
  }
  /** One batch of the same write. Each row's id is its retry key unless it names one. */
  function invokeMany(
    rows: ({ key?: string; accountAndAttach?: DatasetInvocation["accountAndAttach"] } & Record<
      string,
      unknown
    >)[],
    overrides: Partial<DatasetInvocationBatch> = {},
  ) {
    return supervisor.invokeMany({
      scope,
      tables: options.tables ?? ["items"],
      operation: "run",
      caller: { kind: "owner" },
      callerKey: "owner",
      authorize,
      rows: rows.map(({ key, accountAndAttach, ...input }) => ({
        input: input as DatasetInvocation["input"],
        idempotencyKey: key ?? String(input.id),
        payloadSha256: hash(JSON.stringify(input)),
        ...(accountAndAttach ? { accountAndAttach } : {}),
      })),
      ...overrides,
    });
  }
  const items = async () => (await invoke({}, { readOnly: true })).result;
  const saved = () =>
    db
      .prepare("SELECT idempotency_key key,revision FROM dohc_dataset_events ORDER BY revision")
      .all()
      .map((row) => ({ ...row }));
  return {
    db,
    journal,
    supervisor,
    invoke,
    invokeMany,
    items,
    saved,
    scope,
    authorize,
    initialize,
    directory,
  };
}

function migration(
  f: Awaited<ReturnType<typeof fixture>>,
  overrides: Partial<DatasetMigration> = {},
): DatasetMigration {
  return {
    scope: f.scope,
    tables: ["items"],
    newTables: ["items"],
    expected: f.journal.head(f.scope, f.authorize).cursor,
    authorize: f.authorize,
    approvedRevisionHash: hash("approved-migrated"),
    definitionJson: '{"version":2}',
    schemaSql:
      "CREATE TABLE items(id TEXT PRIMARY KEY NOT NULL,value TEXT NOT NULL, note TEXT NOT NULL DEFAULT '');",
    source: source.replace(
      "INSERT INTO items VALUES(?,?)",
      "INSERT INTO items(id,value) VALUES(?,?)",
    ),
    migrationSql:
      "ALTER TABLE items ADD COLUMN note TEXT NOT NULL DEFAULT ''; UPDATE items SET note='migrated';",
    ...overrides,
  };
}

it("removes each preview directory once when two retirements overlap", async () => {
  const acquire = ownership.acquireSupervisorOwnership;
  const removed: string[] = [];
  const spy = vi.spyOn(ownership, "acquireSupervisorOwnership").mockImplementation(async (root) => {
    const owner = await acquire(root);
    return {
      ...owner,
      removeDirectory: async (path) => {
        removed.push(path);
        return owner.removeDirectory(path);
      },
    };
  });
  try {
    const f = await fixture();
    await f.supervisor.prepareMigration({ ...migration(f), authorityKey: "owner-v1" });
    removed.length = 0;
    await Promise.all([f.supervisor.retire(f.scope), f.supervisor.retire(f.scope)]);
    expect(removed.length).toBeGreaterThan(0);
    expect(new Set(removed).size).toBe(removed.length);
  } finally {
    spy.mockRestore();
  }
});

it("rejects changed owner and stale data and replaces a discarded candidate without leaks", async () => {
  let balance = 0;
  const f = await fixture({
    maintenanceStorage: {
      authorize() {},
      account({ bytes }) {
        balance += bytes;
      },
    },
  });
  await f.invoke({ id: "one", value: "original" });
  const candidate = await f.supervisor.prepareMigration({
    ...migration(f),
    authorityKey: "owner-v1",
  });
  const access = {
    scope: f.scope,
    tables: ["items"],
    candidateId: candidate.candidateId,
    authorityKey: "owner-v1",
    authorize: f.authorize,
  };
  expect(() => f.supervisor.migrationPreviewPage({ ...access, authorityKey: "other" })).toThrow(
    "no longer available",
  );
  await f.invoke({ id: "two", value: "changed" }, { idempotencyKey: "second" });
  await expect(
    f.supervisor.approveMigration({ ...access, checkpointSha256: candidate.checkpointSha256 }),
  ).rejects.toThrow("The Collection changed");
  const replacement = await f.supervisor.prepareMigration({
    ...migration(f),
    authorityKey: "owner-v1",
  });
  expect(
    f.journal.checkpointStages({ workspaceId: f.scope.workspaceId, authorize: f.authorize }),
  ).toHaveLength(2);
  await f.supervisor.discardMigration({ ...access, candidateId: replacement.candidateId });
  expect(balance).toBe(0);
  expect(
    f.journal.checkpointStages({ workspaceId: f.scope.workspaceId, authorize: f.authorize }),
  ).toEqual([]);
});

function launcher(
  hook: (command: any, controls: { stop(): void; deliver(): void }) => void,
  observe?: (message: unknown) => void,
): AppRuntimeLauncher {
  return (options) => {
    const child = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", options.entryPath],
      {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        serialization: "advanced",
        windowsHide: true,
      },
    );
    child.on("error", options.onError);
    child.on("close", options.onExit);
    child.on("message", (message) => {
      observe?.(message);
      options.onMessage(message);
    });
    return {
      postMessage(message) {
        hook(message, {
          stop: () => child.kill("SIGKILL"),
          deliver: () => child.send(message as object),
        });
      },
      kill() {
        child.kill("SIGKILL");
      },
    };
  };
}

it("retires active and queued operations after permanent deletion without reviving their worker", async () => {
  const hold = holdFirstAction();
  const f = await fixture({ launch: hold.launch });
  const first = f.invoke({ id: "first", value: "private" });
  const firstCheck = expect(first).rejects.toThrow();
  await hold.holding;
  const queued = f.invoke({ id: "queued", value: "private" }, { idempotencyKey: "queued" });
  const queuedCheck = expect(queued).rejects.toMatchObject({
    name: "DatasetChangedError",
    message: "This Collection was permanently deleted.",
  });
  f.journal.destroy({
    expected: f.journal.head(f.scope, f.authorize).cursor,
    authorize: f.authorize,
  });
  await f.supervisor.retire(f.scope);
  await Promise.all([firstCheck, queuedCheck]);
  await expect(f.invoke({ id: "retry", value: "private" })).rejects.toThrow("deleted");
  expect(f.db.prepare("SELECT count(*) n FROM dohc_dataset_events").get()!.n).toBe(0);
});

it("rejects corrupted checkpoint ranges before starting a worker", async () => {
  let launches = 0;
  const f = await fixture({
    launch: launcher((_command, controls) => {
      launches++;
      controls.deliver();
    }),
    transform: (journal) => ({
      ...journal,
      exportBlob(input) {
        const bytes = journal.exportBlob(input);
        bytes[bytes.length - 1] ^= 1;
        return bytes;
      },
    }),
  });
  await expect(f.invoke({}, { readOnly: true })).rejects.toMatchObject({
    code: "reopen_failed",
    retryAfterMs: 5_000,
    cause: { message: "This Collection's saved records are damaged." },
  });
  expect(launches).toBe(0);
  await expect(f.invoke({}, { readOnly: true })).rejects.toMatchObject({
    code: "dataset_reopen_wait",
  });
});

it("does not activate a migration whose owner was revoked during worker execution", async () => {
  let revoke = () => {};
  const f = await fixture({
    launch: launcher((command, controls) => {
      if (command.command.kind === "migrateCheckpoint") revoke();
      controls.deliver();
    }),
  });
  revoke = () => f.db.exec("UPDATE grants SET allowed=0");
  await expect(f.supervisor.migrate(migration(f))).rejects.toThrow("denied");
  expect(f.db.prepare("SELECT revision FROM dohc_dataset_journals").get()!.revision).toBe(0);
});

it("withholds migrated state if owner access is revoked after the journal commits", async () => {
  let revoke = () => {};
  const f = await fixture({
    transform: (journal) => ({
      ...journal,
      transitionCheckpoint(input) {
        const result = journal.transitionCheckpoint(input);
        revoke();
        return result;
      },
    }),
  });
  revoke = () => f.db.exec("UPDATE grants SET allowed=0");
  await expect(f.supervisor.migrate(migration(f))).rejects.toThrow("denied");
  expect(f.db.prepare("SELECT revision FROM dohc_dataset_journals").get()!.revision).toBe(1);
  await expect(f.invoke({}, { readOnly: true })).rejects.toThrow("denied");
});

it("recovers committed data after the worker dies before finalization", async () => {
  let killed = false;
  const f = await fixture({
    launch: launcher((command, controls) => {
      if (command.command.kind === "finalize" && !killed) {
        killed = true;
        controls.stop();
      } else controls.deliver();
    }),
  });
  await expect(f.invoke({ id: "once", value: "saved" })).rejects.toThrow("stopped");
  expect(await f.invoke({ id: "once", value: "saved" })).toMatchObject({
    replayed: true,
    revision: 1,
  });
  expect((await f.invoke({}, { readOnly: true })).result).toEqual([{ id: "once", value: "saved" }]);
});

it("saves a batch as one event and receipt per row, and skips only the row that is refused", async () => {
  let transactions = 0;
  const f = await fixture({
    transform: (journal) => ({
      ...journal,
      commitDrafts(drafts, authorize) {
        transactions++;
        return journal.commitDrafts(drafts, authorize);
      },
    }),
  });
  const batch = await f.invokeMany([
    { id: "a", value: "1" },
    { id: "full", refuse: true },
    { id: "b", value: "2" },
  ]);
  expect(batch.rows).toEqual([
    { kind: "saved", result: [{ id: "a", value: "1" }], revision: 1, replayed: false },
    { kind: "refused", code: "full", message: "No spaces remain." },
    {
      kind: "saved",
      result: [
        { id: "a", value: "1" },
        { id: "b", value: "2" },
      ],
      revision: 2,
      replayed: false,
    },
  ]);
  expect(batch).toMatchObject({ revision: 2 });
  expect(batch).not.toHaveProperty("error");
  expect(transactions).toBe(1);
  expect(f.saved()).toEqual([
    { key: "a", revision: 1 },
    { key: "b", revision: 2 },
  ]);
  // The warm worker carries on from the batch, and a row's key works in a single save too.
  expect(await f.invoke({ id: "a", value: "1" }, { idempotencyKey: "a" })).toMatchObject({
    replayed: true,
    revision: 1,
  });
  expect((await f.invoke({ id: "c", value: "3" }, { idempotencyKey: "c" })).revision).toBe(3);
});

it("keeps an earlier row error when another writer saves a later key", async () => {
  let competing = false;
  const f = await fixture({
    transform: (journal) => ({
      ...journal,
      commitDrafts(drafts, authorize) {
        if (competing) journal.commitDrafts(drafts.slice(0, 1), authorize);
        return journal.commitDrafts(drafts, authorize);
      },
    }),
  });
  await f.invokeMany([{ id: "a", value: "1" }]);
  competing = true;
  const result = await f.invokeMany([
    { id: "a", value: "different" },
    { id: "b", value: "2" },
  ]);
  expect(result.rows).toMatchObject([{ kind: "failed" }, { kind: "not_run" }]);
  expect(result.error).toMatchObject({ message: expect.stringContaining("different") });

  const rolledBack = await f.invokeMany([
    { id: "c", value: "3" },
    { id: "a", value: "different" },
  ]);
  expect(rolledBack.rows).toEqual([{ kind: "not_run" }, { kind: "not_run" }]);
  expect(rolledBack).not.toHaveProperty("error");

  competing = false;
  const stopped = await f.invokeMany([
    { id: "a", value: "different" },
    {
      id: "d",
      value: "4",
      accountAndAttach() {
        throw Error("quota full");
      },
    },
  ]);
  expect(stopped.rows).toMatchObject([
    { kind: "failed" },
    { kind: "failed", message: "quota full" },
  ]);
  expect(stopped.error).toMatchObject({ message: "quota full" });
});

it("answers rows that are already saved, and fails only a key reused for other values", async () => {
  const f = await fixture();
  await f.invokeMany([{ id: "a", value: "1" }]);
  const again = await f.invokeMany([
    { id: "a", value: "1" },
    { key: "a", id: "other", value: "9" },
    { id: "b", value: "2" },
  ]);
  expect(again.rows).toMatchObject([
    { kind: "saved", revision: 1, replayed: true },
    { kind: "failed", message: expect.stringContaining("different") },
    { kind: "saved", revision: 2, replayed: false },
  ]);
  expect(await f.items()).toEqual([
    { id: "a", value: "1" },
    { id: "b", value: "2" },
  ]);
});

it("continues past a retry conflict across separately bundled journal and supervisor entries", async () => {
  const { createDatasetJournal, JournalError, RETRY_KEY_USED } =
    await import("@dohc/app-backend-runtime/journal");
  const { createDatasetSupervisor } = await import("@dohc/app-backend-runtime/supervisor");
  const f = await fixture({ maxWorkers: 1 }, { createDatasetJournal, createDatasetSupervisor });
  const cress = { key: "plant-cress", id: "Cress", value: "3" };
  const basil = { key: "plant-basil", id: "Basil", value: "4" };
  const chive = { key: "plant-chive", id: "Chive", value: "5" };
  await f.invokeMany([cress, basil]);

  const retry = await f.invokeMany([cress, { ...basil, value: "40" }, chive]);
  expect(retry.rows).toMatchObject([
    { kind: "saved", revision: 1, replayed: true },
    { kind: "failed", message: RETRY_KEY_USED },
    { kind: "saved", revision: 3, replayed: false },
  ]);
  expect(retry.error).toBeInstanceOf(JournalError);
  expect(retry.error).toMatchObject({ code: "conflict" });
  expect(f.saved()).toEqual([
    { key: cress.key, revision: 1 },
    { key: basil.key, revision: 2 },
    { key: chive.key, revision: 3 },
  ]);
  expect(await f.items()).toEqual([
    { id: "Basil", value: "4" },
    { id: "Chive", value: "5" },
    { id: "Cress", value: "3" },
  ]);
});

it("saves nothing when the worker or the commit is lost, and a retry saves each row once", async () => {
  let lose = true;
  const f = await fixture({
    transform: (journal) => ({
      ...journal,
      commitDrafts(drafts, authorize) {
        if (!lose) return journal.commitDrafts(drafts, authorize);
        lose = false;
        throw Error("process stopped");
      },
    }),
  });
  const rows = [
    { id: "a", value: "1" },
    { id: "b", value: "2" },
  ];
  await expect(f.invokeMany(rows)).rejects.toThrow("process stopped");
  expect(f.saved()).toEqual([]);
  // The worker had finished both rows, so it must not answer reads with them.
  expect(await f.items()).toEqual([]);
  expect((await f.invokeMany(rows)).rows).toMatchObject([
    { kind: "saved", replayed: false },
    { kind: "saved", replayed: false },
  ]);
  expect(await f.items()).toEqual(rows);
});

it("answers a batch whose reply was lost from its receipts", async () => {
  let lose = true;
  const f = await fixture({
    transform: (journal) => ({
      ...journal,
      commitDrafts(drafts, authorize) {
        const result = journal.commitDrafts(drafts, authorize);
        if (!lose) return result;
        lose = false;
        throw Error("reply lost");
      },
    }),
  });
  const rows = [
    { id: "a", value: "1" },
    { id: "b", value: "2" },
  ];
  await expect(f.invokeMany(rows)).rejects.toThrow("reply lost");
  expect((await f.invokeMany(rows)).rows).toMatchObject([
    { kind: "saved", revision: 1, replayed: true },
    { kind: "saved", revision: 2, replayed: true },
  ]);
  expect(await f.items()).toEqual(rows);
});

it("asks for a row again when its key was saved after it ran", async () => {
  let other = true;
  const f = await fixture({
    transform: (journal) => ({
      ...journal,
      commitDrafts(drafts, authorize) {
        if (other) {
          other = false;
          journal.commitDrafts(drafts.slice(0, 1), authorize);
        }
        return journal.commitDrafts(drafts, authorize);
      },
    }),
  });
  const rows = [
    { id: "a", value: "1" },
    { id: "b", value: "2" },
  ];
  const first = await f.invokeMany(rows);
  expect(first.rows).toEqual([{ kind: "not_run" }, { kind: "not_run" }]);
  expect(first).not.toHaveProperty("error");
  expect((await f.invokeMany(rows)).rows).toMatchObject([
    { kind: "saved", replayed: true },
    { kind: "saved", replayed: false },
  ]);
  expect(await f.items()).toEqual(rows);
});

it.each(["prepare", "finalize"])(
  "keeps the rows before a worker that dies in %s, and leaves the rest to send again",
  async (kind) => {
    let seen = 0;
    const f = await fixture({
      launch: launcher((command, controls) => {
        if (command.command.kind === kind && ++seen === 2) controls.stop();
        else controls.deliver();
      }),
    });
    const rows = [
      { id: "a", value: "1" },
      { id: "b", value: "2" },
      { id: "c", value: "3" },
    ];
    const batch = await f.invokeMany(rows);
    expect(batch.rows).toMatchObject([
      { kind: "saved", revision: 1 },
      { kind: "failed", message: expect.stringContaining("stopped") },
      { kind: "not_run" },
    ]);
    expect(batch.error).toBeInstanceOf(Error);
    expect(f.saved()).toEqual([{ key: "a", revision: 1 }]);
    expect((await f.invokeMany(rows)).rows.map((row) => row.kind)).toEqual([
      "saved",
      "saved",
      "saved",
    ]);
    expect(await f.items()).toEqual(rows);
  },
);

it("keeps the rows before one whose accounting refuses, with no trace of the later ones", async () => {
  const f = await fixture();
  let full = true;
  const rows = [
    { id: "a", value: "1" },
    {
      id: "b",
      value: "2",
      accountAndAttach() {
        f.db.exec("UPDATE files SET attached=attached+1");
        if (full) throw Error("quota full");
      },
    },
    { id: "c", value: "3" },
    { id: "late", refuse: true },
  ];
  const batch = await f.invokeMany(rows);
  expect(batch.rows).toMatchObject([
    { kind: "saved", revision: 1 },
    { kind: "failed", message: "quota full" },
    { kind: "not_run" },
    { kind: "not_run" },
  ]);
  expect(batch.revision).toBe(1);
  expect(f.db.prepare("SELECT attached FROM files").get()!.attached).toBe(0);
  expect(await f.items()).toEqual([{ id: "a", value: "1" }]);
  full = false;
  expect((await f.invokeMany(rows)).rows.map((row) => row.kind)).toEqual([
    "saved",
    "saved",
    "saved",
    "refused",
  ]);
  expect(f.saved().map((row) => row.key)).toEqual(["a", "b", "c"]);
});

it.each([
  { when: "before it starts", ran: 0 },
  { when: "while a row runs", ran: 3 },
  { when: "just before its save", ran: 3 },
  { when: "while its last row is saved", ran: 3 },
])(
  "saves no row of a batch when access ends $when, and a retry saves each once",
  async (moment) => {
    let allowed = true,
      ran = 0;
    const lose = (when: string) => {
      if (when === moment.when) allowed = false;
    };
    const f = await fixture({
      launch: launcher((command, controls) => {
        if (command.command.kind === "prepare" && ++ran === 2) lose("while a row runs");
        controls.deliver();
      }),
    });
    const authorize = () => {
      if (!allowed) throw Error("denied");
    };
    const rows = [
      { id: "a", value: "1" },
      { id: "full", refuse: true },
      {
        id: "b",
        value: "2",
        accountAndAttach: () => lose("while its last row is saved"),
      },
    ];
    lose("before it starts");
    // The whole call fails, so the row the app refused is not reported as final either.
    await expect(
      f.invokeMany(rows, {
        authorize,
        beforeCommit: async () => lose("just before its save"),
      }),
    ).rejects.toThrow("denied");
    expect(ran).toBe(moment.ran);
    expect(f.saved()).toEqual([]);
    expect(await f.items()).toEqual([]);
    allowed = true;
    const retry = () => f.invokeMany(rows.map(({ accountAndAttach: _, ...row }) => row));
    expect((await retry()).rows).toMatchObject([
      { kind: "saved", revision: 1, replayed: false },
      { kind: "refused", code: "full" },
      { kind: "saved", revision: 2, replayed: false },
    ]);
    expect((await retry()).rows).toMatchObject([
      { kind: "saved", revision: 1, replayed: true },
      { kind: "refused", code: "full" },
      { kind: "saved", revision: 2, replayed: true },
    ]);
    expect(await f.items()).toEqual([
      { id: "a", value: "1" },
      { id: "b", value: "2" },
    ]);
  },
);

it("checks access as often for a long batch as for a short one", async () => {
  const f = await fixture();
  const checks = async (from: number, count: number) => {
    let seen = 0;
    const rows = Array.from({ length: count }, (_, n) => ({ id: `${from + n}`, value: "x" }));
    const batch = await f.invokeMany(rows, { authorize: () => void seen++ });
    expect(batch.rows.every((row) => row.kind === "saved")).toBe(true);
    return seen;
  };
  await checks(0, 1);
  expect(await checks(10, 20)).toBe(await checks(100, 2));
});

it("ends a slow batch after about a second and leaves the rest to send again", async () => {
  const f = await fixture();
  const clock = vi.spyOn(performance, "now");
  let at = 0;
  clock.mockImplementation(() => (at += 400));
  cleanups.push(async () => clock.mockRestore());
  const rows = Array.from({ length: 20 }, (_, index) => ({ id: String(index), value: "x" }));
  const { rows: outcomes } = await f.invokeMany(rows);
  const done = outcomes.filter((row) => row.kind === "saved").length;
  expect(done).toBeGreaterThan(0);
  expect(done).toBeLessThan(rows.length);
  expect(outcomes.slice(done).every((row) => row.kind === "not_run")).toBe(true);
  expect(f.saved()).toHaveLength(done);
});

it("does not commit a prepared write after revocation", async () => {
  let revoke = () => {};
  const f = await fixture({
    launch: launcher((command, controls) => {
      if (command.command.kind === "prepare") revoke();
      controls.deliver();
    }),
  });
  revoke = () => f.db.exec("UPDATE grants SET allowed=0");
  await expect(f.invoke({ id: "blocked", value: "private" })).rejects.toThrow("denied");
  expect(f.db.prepare("SELECT count(*) AS n FROM dohc_dataset_events").get()!.n).toBe(0);
});

it("withholds committed results and receipts when authority is revoked before disclosure", async () => {
  let revoke = () => {};
  const f = await fixture({
    launch: launcher((command, controls) => {
      if (command.command.kind === "finalize") revoke();
      controls.deliver();
    }),
  });
  revoke = () => f.db.exec("UPDATE grants SET allowed=0");
  await expect(f.invoke({ id: "saved", value: "private" })).rejects.toThrow("denied");
  expect(f.db.prepare("SELECT count(*) AS n FROM dohc_dataset_events").get()!.n).toBe(1);
  await expect(f.invoke({ id: "saved", value: "private" })).rejects.toThrow("denied");
});

it("rolls back file associations and data together when accounting refuses", async () => {
  const f = await fixture();
  const fileId = "receipt_file_0001";
  await expect(
    f.invoke(
      { id: "blocked", value: "private", file: fileId },
      {
        files: [
          {
            fileId,
            name: "receipt.png",
            contentType: "image/png",
            byteLength: 10,
            sha256: hash("file"),
          },
        ],
        accountAndAttach(allocation) {
          expect(allocation.attachedFileIds).toEqual([fileId]);
          f.db.exec("UPDATE files SET attached=1");
          throw Error("quota full");
        },
      },
    ),
  ).rejects.toThrow("quota full");
  expect(f.db.prepare("SELECT attached FROM files").get()!.attached).toBe(0);
  expect((await f.invoke({}, { readOnly: true })).result).toEqual([]);
});

it("keeps recently used Collections warm when a fifth needs a worker", async () => {
  const opened: string[] = [];
  const f = await fixture({
    launch: launcher(({ command }, controls) => {
      if (command.kind === "open") opened.push(command.input.scope.datasetId);
      controls.deliver();
    }),
  });
  for (const datasetId of "ABCDE") f.initialize(datasetId);
  for (const datasetId of "ABCDAEABAB")
    expect(
      (await f.invoke({}, { scope: { ...f.scope, datasetId }, readOnly: true })).result,
    ).toEqual([]);
  // A's second read protects it from E. Reopening B then evicts C.
  expect(opened).toEqual(["A", "B", "C", "D", "E", "B"]);
});

/** One worker slot, an idle limit that passes at once, and a host that keeps every idle worker. */
async function keptWarm() {
  const opened: string[] = [],
    kept = new Set<() => void>();
  let kill = () => {},
    exited!: () => void;
  const exit = new Promise<void>((resolve) => (exited = resolve));
  const launch = launcher(({ command }, controls) => {
    if (command.kind === "open") opened.push(command.input.scope.datasetId);
    kill = controls.stop;
    controls.deliver();
  });
  const f = await fixture({
    maxWorkers: 1,
    idleMs: 1,
    keepWarm(stop) {
      kept.add(stop);
      return () => void kept.delete(stop);
    },
    launch: (options) =>
      launch({
        ...options,
        onExit(code) {
          options.onExit(code);
          exited();
        },
      }),
  });
  const workers = () => readdir(join(f.directory, "workers"), { recursive: true });
  const files = async () => (await workers()).filter((name) => name.endsWith("app.sqlite")).length;
  await f.invoke({ id: "first", value: "saved" });
  await vi.waitFor(() => expect(kept.size).toBe(1), workerWait);
  return { ...f, opened, kept, files, kill: () => kill(), exited: () => exit };
}

it("reuses a kept worker, and stops it when the host, another Collection or a deletion asks", async () => {
  const f = await keptWarm();
  expect(await f.items()).toEqual([{ id: "first", value: "saved" }]);
  expect(f.opened).toEqual(["dataset"]);
  await vi.waitFor(() => expect(f.kept.size).toBe(1), workerWait);

  f.initialize("other");
  await f.invoke({}, { scope: { ...f.scope, datasetId: "other" }, readOnly: true });
  expect(f.opened).toEqual(["dataset", "other"]);
  await vi.waitFor(() => expect(f.kept.size).toBe(1), workerWait);
  [...f.kept][0]!();
  expect(f.kept.size).toBe(0);
  await vi.waitFor(async () => expect(await f.files()).toBe(0), workerWait);

  await f.items();
  await vi.waitFor(() => expect(f.kept.size).toBe(1), workerWait);
  f.journal.destroy({
    expected: f.journal.head(f.scope, f.authorize).cursor,
    authorize: f.authorize,
  });
  await f.supervisor.retire(f.scope);
  expect(f.kept.size).toBe(0);
  expect(await f.files()).toBe(0);
});

it("stops a kept worker on close, and leaves none of its files", async () => {
  const f = await keptWarm();
  expect(await f.files()).toBe(1);
  await f.supervisor.close();
  expect(f.kept.size).toBe(0);
  expect(await f.files()).toBe(0);
});

it("reopens a kept worker that died instead of failing the next request", async () => {
  const f = await keptWarm();
  f.kill();
  // Wait for the supervisor's own exit notice: before it, the worker still looks usable.
  await f.exited();
  expect(await f.items()).toEqual([{ id: "first", value: "saved" }]);
  expect(f.opened).toEqual(["dataset", "dataset"]);
});

it("keeps independent datasets isolated while evicting idle workers", async () => {
  const f = await fixture({ maxWorkers: 1 });
  f.initialize("other");
  await f.invoke({ id: "first", value: "private" });
  expect(
    (await f.invoke({}, { scope: { ...f.scope, datasetId: "other" }, readOnly: true })).result,
  ).toEqual([]);
  expect((await f.invoke({}, { readOnly: true })).result).toEqual([
    { id: "first", value: "private" },
  ]);
});

/** A worker launcher that holds the first Collection action until the test releases it. */
function holdFirstAction() {
  let release: (() => void) | undefined, started!: () => void;
  const holding = new Promise<void>((resolve) => {
    started = resolve;
  });
  const launch = launcher((command, controls) => {
    if (command.command.kind === "prepare" && !release) {
      release = controls.deliver;
      started();
      return;
    }
    controls.deliver();
  });
  return { launch, holding, release: () => release!() };
}

it("waits for a busy worker instead of refusing another Collection", workerWait, async () => {
  const hold = holdFirstAction();
  const f = await fixture({ maxWorkers: 1, launch: hold.launch });
  f.initialize("other");
  const first = f.invoke({ id: "first", value: "saved" });
  await hold.holding;
  const other = f.invoke({}, { scope: { ...f.scope, datasetId: "other" }, readOnly: true });
  const settled = vi.fn();
  other.then(settled, settled);
  await new Promise(setImmediate);
  expect(settled).not.toHaveBeenCalled();
  hold.release();
  expect((await first).revision).toBe(1);
  expect((await other).result).toEqual([]);
});

it("stops waiting for a busy worker at the deadline or when cancelled", workerWait, async () => {
  const hold = holdFirstAction();
  const f = await fixture({ maxWorkers: 1, queueMs: 2000, launch: hold.launch });
  f.initialize("other");
  const other = { scope: { ...f.scope, datasetId: "other" }, readOnly: true };
  const first = f.invoke({ id: "first", value: "saved" });
  await hold.holding;
  await expect(f.invoke({}, other)).rejects.toMatchObject({ code: "queue_deadline" });
  const cancel = new AbortController();
  const cancelled = f.invoke({}, { ...other, signal: cancel.signal });
  await new Promise(setImmediate);
  cancel.abort(new Error("The list closed."));
  await expect(cancelled).rejects.toThrow("The list closed.");
  hold.release();
  expect((await first).revision).toBe(1);
  // Neither left a worker or a waiting place behind.
  expect((await f.invoke({}, other)).result).toEqual([]);
});

it("counts requests waiting for a worker toward the 128-request limit", workerWait, async () => {
  const hold = holdFirstAction();
  const f = await fixture({ maxWorkers: 1, launch: hold.launch });
  for (const datasetId of ["b", "c", "d"]) f.initialize(datasetId);
  const read = (datasetId: string) =>
    f.invoke({}, { scope: { ...f.scope, datasetId }, readOnly: true });
  const first = f.invoke({ id: "first", value: "saved" });
  await hold.holding;
  // 63 queued behind the held action, then b's first request waits for the worker with 63 queued
  // behind it, and c's waits too: 128 in all.
  const waiting = [
    ...Array.from({ length: 63 }, () => read(f.scope.datasetId)),
    ...Array.from({ length: 64 }, () => read("b")),
    read("c"),
  ];
  await new Promise(setImmediate);
  await expect(read("d")).rejects.toMatchObject({
    code: "queue_full",
    message: "dohc has 128 Collection requests waiting, which is its limit. Try again in a moment.",
  });
  hold.release();
  expect((await first).revision).toBe(1);
  for (const result of await Promise.all(waiting)) expect(result.result).toEqual(expect.any(Array));
});

/** Keeps two requests to each of these Collections going until stopped, and reports how many were answered. */
function keepBusy(f: Awaited<ReturnType<typeof fixture>>, datasetIds: string[], refuse: boolean) {
  let stopped = false,
    answered = 0;
  const readers = datasetIds.flatMap((datasetId) =>
    Array.from({ length: 2 }, async () => {
      while (!stopped) {
        const request = f.invoke({ refuse }, { scope: { ...f.scope, datasetId }, readOnly: true });
        if (refuse) await expect(request).rejects.toThrow("No spaces remain.");
        else await request;
        answered++;
      }
    }),
  );
  return {
    answered: () => answered,
    async stop() {
      stopped = true;
      await Promise.all(readers);
    },
  };
}

it.each([
  { workers: 1, busy: ["a"], refuse: false },
  { workers: 1, busy: ["a", "b"], refuse: false },
  { workers: 1, busy: ["a"], refuse: true },
  { workers: 2, busy: ["a", "b", "c"], refuse: false },
])(
  "gives another account a turn while one keeps $busy on $workers workers busy (refused: $refuse)",
  async ({ workers, busy, refuse }) => {
    const f = await fixture({
      maxWorkers: workers,
      accountOf: ({ workspaceId }) => workspaceId,
    });
    for (const datasetId of busy) f.initialize(datasetId);
    f.initialize("theirs", "another");
    const first = keepBusy(f, busy, refuse);
    try {
      await vi.waitFor(() => expect(first.answered()).toBeGreaterThan(10), workerWait);
      const other = await f.invoke(
        {},
        {
          scope: { workspaceId: "another", datasetId: "theirs" },
          readOnly: true,
          signal: AbortSignal.timeout(10_000),
        },
      );
      expect(other.result).toEqual([]);
    } finally {
      await first.stop();
    }
  },
);

it(
  "answers a finished request before its worker stops for another account",
  workerWait,
  async () => {
    const hold = holdFirstAction();
    const order: string[] = [];
    const f = await fixture({
      maxWorkers: 1,
      accountOf: ({ workspaceId }) => workspaceId,
      launch: (options) =>
        hold.launch({
          ...options,
          onExit: (...exit) => {
            order.push("stopped");
            options.onExit(...exit);
          },
        }),
    });
    f.initialize("theirs", "another");
    const first = f.invoke({ id: "first", value: "saved" }).then((result) => {
      order.push("answered");
      return result;
    });
    await hold.holding;
    const other = f.invoke(
      {},
      { scope: { workspaceId: "another", datasetId: "theirs" }, readOnly: true },
    );
    // Past the first request's turn.
    await new Promise(setImmediate);
    const now = performance.now.bind(performance);
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now() + 2_100);
    cleanups.push(async () => clock.mockRestore());
    hold.release();
    expect((await first).revision).toBe(1);
    expect((await other).result).toEqual([]);
    expect(order.slice(0, 2)).toEqual(["answered", "stopped"]);
    expect(await f.items()).toEqual([{ id: "first", value: "saved" }]);
  },
);

it(
  "reopens a Collection each turn while its account has no room to save a copy of it",
  // It opens a worker five times.
  { timeout: 5 * DEFAULT_LIMITS.deadlineMs },
  async () => {
    let refused = 0;
    const f = await fixture({
      maxWorkers: 1,
      accountOf: ({ workspaceId }) => workspaceId,
      // Every replay counts as costly.
      replayCacheMs: 0,
      nowMs: () => 0,
      maintenanceStorage: {
        authorize() {},
        account({ scope, bytes }) {
          if (scope.workspaceId !== "workspace" || bytes <= 0) return;
          refused++;
          throw Error("Storage is full.");
        },
      },
    });
    f.initialize("theirs", "another");
    await f.invoke({ id: "one", value: "saved" });
    for (let turn = 0; turn < 2; turn++) {
      // The only worker goes to the other account, so the next read reopens this one.
      await f.invoke(
        {},
        { scope: { workspaceId: "another", datasetId: "theirs" }, readOnly: true },
      );
      const before = refused;
      expect(await f.items()).toEqual([{ id: "one", value: "saved" }]);
      expect(refused).toBeGreaterThan(before);
    }
  },
);

it("says storage is full only when that is why a Collection can't reopen", workerWait, async () => {
  let now = 0,
    refuse: (() => Error) | undefined;
  const asked: { bytes: number; needed?: boolean }[] = [],
    logged: string[] = [];
  const f = await fixture({
    maxWorkers: 1,
    // Every replayed event with more left to replay needs a saved copy.
    replayCacheMs: 0,
    nowMs: () => now,
    onMaintenanceError: (_scope, error) => logged.push((error as Error).message),
    maintenanceStorage: {
      authorize() {},
      account({ scope, bytes, needed }) {
        if (scope.workspaceId !== "workspace" || bytes <= 0) return;
        asked.push({ bytes, needed });
        if (refuse) throw refuse();
      },
    },
  });
  f.initialize("other", "elsewhere");
  await f.invoke({ id: "one", value: "saved" }, { idempotencyKey: "one" });
  await f.invoke({ id: "two", value: "saved" }, { idempotencyKey: "two" });
  await f.invoke({}, { scope: { workspaceId: "elsewhere", datasetId: "other" }, readOnly: true });

  refuse = () => new DatasetStorageFullError("There is no room.");
  await expect(f.items()).rejects.toMatchObject({
    code: "replay_not_saved",
    message: "There is no room. Try again later.",
  });
  await expect(f.items()).rejects.toThrow("There is no room. Try again in 5 seconds.");
  // The reservation is what the copy can hold, not the Collection's 128 MiB limit.
  expect(asked).toHaveLength(1);
  expect(asked[0]!.needed).toBe(true);
  expect(asked[0]!.bytes).toBeLessThan(1024 * 1024);

  now = 5_000;
  refuse = () => new Error("C:/private/path broke");
  await expect(f.items()).rejects.toThrow(
    "dohc could not save this Collection's records. Try again.",
  );
  await expect(f.items()).rejects.toThrow(
    "This Collection is waiting to reopen. Try again in 10 seconds.",
  );

  // The log names each new reason once, so whoever runs the host can find the current one.
  now = 15_000;
  refuse = () => new DatasetStorageFullError("The disk is full.");
  await expect(f.items()).rejects.toThrow("The disk is full. Try again later.");
  now = 35_000;
  await expect(f.items()).rejects.toThrow("The disk is full. Try again later.");
  expect(logged).toEqual(["There is no room.", "C:/private/path broke", "The disk is full."]);

  now = 75_000;
  refuse = undefined;
  expect(await f.items()).toHaveLength(2);
});

it("keeps a Collection's place when it replaces its own worker", workerWait, async () => {
  const hold = holdFirstAction();
  const f = await fixture({
    maxWorkers: 1,
    schemaSql: `${schemaSql} CREATE TABLE extra(id TEXT PRIMARY KEY NOT NULL);`,
    tables: ["items", "extra"],
    launch: hold.launch,
  });
  f.initialize("other");
  const order: string[] = [];
  const first = f.invoke({ id: "first", value: "saved" });
  await hold.holding;
  // A worker opens for one list of tables, so another list replaces it.
  const replaced = f
    .invoke({}, { tables: ["extra", "items"], readOnly: true })
    .then(() => order.push("replaced"));
  const other = f
    .invoke({}, { scope: { ...f.scope, datasetId: "other" }, readOnly: true })
    .then(() => order.push("other"));
  await new Promise(setImmediate);
  hold.release();
  await Promise.all([first, replaced, other]);
  expect(order).toEqual(["replaced", "other"]);
});

it("keeps waiting room for other accounts", workerWait, async () => {
  const hold = holdFirstAction();
  const f = await fixture({
    maxWorkers: 1,
    accountOf: ({ workspaceId }) => workspaceId.split("-")[0]!,
    launch: hold.launch,
  });
  // One account's Collections count together, whichever workspace they are in.
  for (const [datasetId, workspaceId] of [
    ["b", "workspace"],
    ["c", "workspace-two"],
    ["d", "workspace-two"],
    ["theirs", "another"],
  ])
    f.initialize(datasetId, workspaceId);
  const read = (datasetId: string, workspaceId: string, input = {}) =>
    f.invoke(input, { scope: { workspaceId, datasetId }, readOnly: true });
  const first = f.invoke({ id: "first", value: "saved" });
  await hold.holding;
  const waiting = [
    ...Array.from({ length: 32 }, () => read("b", "workspace")),
    ...Array.from({ length: 32 }, () => read("c", "workspace-two")),
  ];
  await new Promise(setImmediate);
  for (const [datasetId, workspaceId] of [
    ["b", "workspace"],
    ["d", "workspace-two"],
  ] as const)
    await expect(read(datasetId, workspaceId)).rejects.toMatchObject({
      code: "queue_full",
      message:
        "This account has 64 Collection requests waiting, and dohc keeps its last 64 places for others. Try again in a moment.",
    });
  waiting.push(read("theirs", "another"));
  hold.release();
  await first;
  for (const result of await Promise.all(waiting)) expect(result.result).toEqual(expect.any(Array));
});

it("keeps room for other accounts' large requests", workerWait, async () => {
  const hold = holdFirstAction();
  const f = await fixture({
    maxWorkers: 1,
    accountOf: ({ workspaceId }) => workspaceId,
    launch: hold.launch,
  });
  f.initialize("b");
  f.initialize("theirs", "another");
  const first = f.invoke({ id: "first", value: "saved" });
  await hold.holding;
  const cancel = new AbortController();
  /** Each row is 0.85 MiB. */
  const save = (rows: number, datasetId: string, workspaceId = f.scope.workspaceId) =>
    f.invokeMany(
      Array.from({ length: rows }, (_, row) => ({ id: `row-${row}`, value: "x".repeat(890_000) })),
      { scope: { workspaceId, datasetId }, profile: "bulk", signal: cancel.signal },
    );
  const waiting = [save(5, "b")];
  // The limit has room for this one, but then not for another account's.
  await expect(save(7, "b")).rejects.toMatchObject({
    code: "queue_full",
    message:
      "This account has 4.2 MiB of Collection work waiting. With this request's 5.9 MiB it would pass the 8.0 MiB it can have waiting now. Try again in a moment.",
  });
  waiting.push(save(7, "theirs", "another"));
  await new Promise(setImmediate);
  cancel.abort(new Error("The import stopped."));
  for (const request of waiting) await expect(request).rejects.toThrow("The import stopped.");
  hold.release();
  await first;
});

it("saves a small Collection's copy in little room, and gives a refused one's room back", async () => {
  let limit = 1024 * 1024,
    used = 0;
  const refusedAt: number[] = [],
    errors: unknown[] = [];
  const f = await fixture({
    materializationEvents: 1,
    maintenanceStorage: {
      authorize() {},
      account({ bytes, needed }) {
        expect(needed).toBe(false);
        if (bytes > 0 && used + bytes > limit) {
          refusedAt.push(used);
          throw new Error("Storage is full.");
        }
        used += bytes;
      },
    },
    onMaintenanceError: (_scope, error) => errors.push(error),
  });
  const saved = () =>
    f.journal.materialization({ scope: f.scope, authorize: f.authorize })?.cursor.revision;
  const stages = () =>
    f.journal.checkpointStages({ workspaceId: f.scope.workspaceId, authorize: f.authorize });
  await f.invoke({ id: "one", value: "saved" }, { idempotencyKey: "one" });
  await f.invoke({}, { readOnly: true });
  await vi.waitFor(() => expect(saved()).toBe(1), workerWait);
  await vi.waitFor(() => expect(stages()).toEqual([]), workerWait);
  const kept = used;
  expect(errors).toEqual([]);

  // Room for the file but not for the rows made from it.
  limit = used + 40 * 1024;
  await f.invoke({ id: "two", value: "saved" }, { idempotencyKey: "two" });
  await f.invoke({}, { readOnly: true });
  await vi.waitFor(() => expect(errors).toHaveLength(1), workerWait);
  await vi.waitFor(() => expect(used).toBe(kept), workerWait);
  expect(refusedAt).toEqual([expect.any(Number)]);
  expect(refusedAt[0]).toBeGreaterThan(kept);
  expect(stages()).toEqual([]);
  expect(saved()).toBe(1);
  expect(await f.items()).toHaveLength(2);
});

it.each(["full hash", "schema"])(
  "falls back to authoritative history for a cache with damaged %s",
  async (damage) => {
    const f = await fixture({
      materializationEvents: 1,
      maintenanceStorage: { authorize() {}, account() {} },
    });
    await f.invoke({ id: "one", value: "saved" });
    await f.invoke({}, { readOnly: true });
    await vi.waitFor(
      () =>
        expect(
          f.journal.materialization({ scope: f.scope, authorize: f.authorize }),
        ).not.toBeNull(),
      workerWait,
    );
    const cache = f.journal.materialization({ scope: f.scope, authorize: f.authorize })!;
    await f.supervisor.close();
    const bytes = f.journal.materializationBlob({
      scope: f.scope,
      cache,
      offset: 0,
      authorize: f.authorize,
    })!;
    if (damage === "full hash") {
      const corrupted = Uint8Array.from(bytes);
      corrupted[corrupted.length - 1] ^= 1;
      f.db
        .prepare("UPDATE dohc_dataset_checkpoint_chunks SET bytes=? WHERE stage_id=?")
        .run(corrupted, cache.checkpointId);
      f.db
        .prepare("UPDATE dohc_dataset_checkpoint_chunks SET sha256=? WHERE stage_id=?")
        .run(createHash("sha256").update(corrupted).digest("hex"), cache.checkpointId);
    } else {
      const path = join(f.directory, "damaged.sqlite");
      await writeFile(path, bytes);
      const db = new DatabaseSync(path);
      db.exec("ALTER TABLE items ADD COLUMN unexpected TEXT");
      db.close();
      const damaged = await readFile(path),
        sha256 = createHash("sha256").update(damaged).digest("hex");
      let stage = f.journal.stageCheckpoint({
        scope: f.scope,
        expectedBytes: damaged.length,
        sha256,
        authorize: f.authorize,
      });
      f.journal.appendCheckpointChunk({ stage, index: 0, bytes: damaged, authorize: f.authorize });
      stage = f.journal.sealCheckpoint({ stage, authorize: f.authorize });
      f.journal.cacheMaterialization({
        expected: cache.cursor,
        checkpoint: stage,
        authorize: f.authorize,
        account() {},
      });
    }
    const replayed: number[] = [],
      errors: unknown[] = [];
    const reopened = await createDatasetSupervisor({
      journal: f.journal,
      directory: privateFolder(join(f.directory, "workers")),
      onMaintenanceError: (_scope, error) => errors.push(error),
      runtime: {
        launch: launcher((command, controls) => {
          if (command.command.kind === "applyBatch")
            replayed.push(
              ...command.command.input.map((event: { revision: number }) => event.revision),
            );
          controls.deliver();
        }),
      },
    });
    cleanups.push(() => reopened.close());
    const result = await f.invoke({}, { idempotencyKey: "read", readOnly: true }, reopened);
    expect(result.result).toEqual([{ id: "one", value: "saved" }]);
    expect(replayed).toEqual([1]);
    expect(errors).toHaveLength(1);
  },
);

/** Collections A to D held while saving, with E and F replayed and waiting for a turn to save. */
async function fourSavesHeld() {
  const f = await fixture();
  for (const datasetId of "ABCDEF") {
    f.initialize(datasetId);
    for (const id of ["one", "two"])
      await f.invoke(
        { id, value: datasetId },
        { scope: { ...f.scope, datasetId }, idempotencyKey: id },
      );
  }
  await f.supervisor.close();
  const held: Array<() => void> = [],
    // Workers number their own messages, so pending batches can share one id.
    batches: unknown[] = [],
    errors: unknown[] = [];
  let holding = true,
    replayed = 0;
  const supervisor = await createDatasetSupervisor({
    journal: f.journal,
    directory: privateFolder(join(f.directory, "workers")),
    maxWorkers: 6,
    // Every replayed event counts as costly, so each is saved before the next.
    replayCacheMs: 0,
    maintenanceStorage: { authorize() {}, account() {} },
    onMaintenanceError: (_scope, error) => errors.push(error),
    runtime: {
      launch: launcher(
        (message, controls) => {
          if (message.command.kind === "applyBatch") batches.push(message.id);
          if (message.command.kind === "snapshot" && holding) held.push(controls.deliver);
          else controls.deliver();
        },
        (message) => {
          const reply = message as { id?: unknown; ok?: boolean };
          const batch = batches.indexOf(reply.id);
          if (!reply.ok || batch < 0) return;
          batches.splice(batch, 1);
          replayed++;
        },
      ),
    },
  });
  cleanups.push(() => supervisor.close());
  const read = (datasetId: string, signal?: AbortSignal) =>
    f.invoke(
      {},
      { scope: { ...f.scope, datasetId }, idempotencyKey: "read", readOnly: true, signal },
      supervisor,
    );
  const cancel = new AbortController();
  const saving = Promise.all([..."ABCD"].map((datasetId) => read(datasetId)));
  await vi.waitFor(() => expect(held).toHaveLength(4), workerWait);
  const waiting = [read("E"), read("F", cancel.signal)] as const;
  for (const request of waiting) request.catch(() => {});
  await vi.waitFor(() => expect(replayed).toBe(6), workerWait);
  await new Promise(setImmediate);
  return {
    ...f,
    supervisor,
    saving,
    waiting,
    cancel,
    errors,
    saves: () =>
      f.journal.checkpointStages({ workspaceId: f.scope.workspaceId, authorize: f.authorize })
        .length,
    saved: (datasetId: string) =>
      f.journal.materialization({ scope: { ...f.scope, datasetId }, authorize: f.authorize })
        ?.cursor.revision,
    release() {
      holding = false;
      for (const deliver of held) deliver();
    },
  };
}

it("saves four Collections at once while others that replayed wait their turn", async () => {
  const f = await fourSavesHeld();
  expect(f.saves()).toBe(4);
  f.release();
  const reads = [...(await f.saving), ...(await Promise.all(f.waiting))];
  expect(reads.map((read) => read.result)).toEqual(
    [..."ABCDEF"].map((value) => [
      { id: "one", value },
      { id: "two", value },
    ]),
  );
  expect([..."ABCDEF"].map(f.saved)).toEqual([2, 2, 2, 2, 2, 2]);
  expect(f.errors).toEqual([]);
});

it("stops waiting to save when the Collection is deleted or the request is cancelled", async () => {
  const f = await fourSavesHeld();
  const scope = { ...f.scope, datasetId: "E" };
  f.journal.destroy({
    expected: f.journal.head(scope, f.authorize).cursor,
    authorize: f.authorize,
  });
  // The other saves are still held, so neither may wait for them.
  await f.supervisor.retire(scope);
  await expect(f.waiting[0]).rejects.toThrow("This Collection was permanently deleted.");
  f.cancel.abort(new Error("The reader left."));
  await expect(f.waiting[1]).rejects.toThrow("The reader left.");
  expect(f.saves()).toBe(4);
  f.release();
  await f.saving;
  expect(f.saved("F")).toBeUndefined();
  expect(f.errors).toEqual([]);
});

it("refuses cache installation after authority transfers during the snapshot", async () => {
  let release: (() => void) | undefined;
  const errors: unknown[] = [];
  const f = await fixture({
    materializationEvents: 1,
    maintenanceStorage: { authorize() {}, account() {} },
    onMaintenanceError: (_scope, error) => errors.push(error),
    launch: launcher((command, controls) => {
      if (command.command.kind === "snapshot") {
        release = controls.deliver;
        return;
      }
      controls.deliver();
    }),
  });
  const result = await f.invoke({ id: "one", value: "saved" });
  expect(result.revision).toBe(1);
  await vi.waitFor(() => expect(release).toBeTypeOf("function"), workerWait);
  f.journal.fence({
    expected: f.journal.head(f.scope, f.authorize).cursor,
    authorize: f.authorize,
  });
  const after = f.invoke({}, { readOnly: true });
  const check = expect(after).rejects.toThrow("stopped accepting changes to this Collection");
  release!();
  await check;
  expect(f.db.prepare("SELECT count(*) AS n FROM dohc_dataset_materializations").get()!.n).toBe(0);
  await vi.waitFor(
    () =>
      expect(
        f.journal.checkpointStages({ workspaceId: f.scope.workspaceId, authorize: f.authorize }),
      ).toHaveLength(0),
    workerWait,
  );
  expect(errors.length).toBeGreaterThan(0);
  expect(f.db.prepare("SELECT count(*) AS n FROM dohc_dataset_events").get()!.n).toBe(1);
});

it("enforces the worker SQLite memory ceiling and serves the next call cleanly", async () => {
  const probe = new DatabaseSync(":memory:");
  let sqliteEnforcesHardHeap: boolean;
  try {
    sqliteEnforcesHardHeap = sqliteEnforcesHardHeapLimit(
      probe
        .prepare("PRAGMA compile_options")
        .all()
        .map((row) => String(row.compile_options)),
    );
  } finally {
    probe.close();
  }
  const f = await fixture({
    source: `globalThis.operations={
      run(ctx,input){
        if(input.id) ctx.db.execute('INSERT INTO items VALUES(?,?)',[input.id,input.value]);
        return ctx.db.query('SELECT * FROM items ORDER BY id');
      },
      bomb(ctx){
        return ctx.db.query('SELECT length(randomblob(285212672)) AS bytes');
      }
    }`,
  });
  await f.invoke({ id: "one", value: "saved" });
  const bomb = f.invoke({}, { operation: "bomb", idempotencyKey: "bomb", readOnly: true });
  if (sqliteEnforcesHardHeap) {
    await expect(bomb).rejects.toMatchObject({
      name: "AppBackendRuntimeError",
      refusal: {
        code: "resource_limit",
        message: "SQL statement exceeded its 64 MiB SQLite memory limit.",
      },
    });
  } else {
    await expect(bomb).rejects.toMatchObject({
      code: "worker_budget",
      message: expect.stringMatching(
        /^Collection worker memory exceeded its limit of 256 MiB\. It used \d+ MiB\. Stopped while running the Collection action\. Try again\.$/,
      ),
    });
  }
  expect((await f.invoke({}, { readOnly: true })).result).toEqual([{ id: "one", value: "saved" }]);
});

it("still reports a rules change when the new revision is also fenced", async () => {
  const hold = holdFirstAction();
  let changed = false;
  const f = await fixture({
    launch: hold.launch,
    transform: (journal) => ({
      ...journal,
      head(scope, authorize) {
        const current = journal.head(scope, authorize);
        if (!changed) return current;
        return {
          ...current,
          active: false,
          cursor: { ...current.cursor, approvedRevisionHash: hash("new") },
        };
      },
    }),
  });
  const read = f.invoke({}, { readOnly: true });
  await hold.holding;
  changed = true;
  hold.release();
  await expect(read).rejects.toThrow("The Collection's rules changed.");
});

it("refuses a SQL read whose Collection changed while running on a warm worker", async () => {
  let change: ((cursor: DatasetCursor) => DatasetCursor) | undefined;
  const f = await fixture({
    transform: (journal) => ({
      ...journal,
      head(scope, authorize) {
        const current = journal.head(scope, authorize);
        return change ? { ...current, cursor: change(current.cursor) } : current;
      },
    }),
    launch: launcher((command, controls) => {
      if (command.command.kind === "querySql")
        change = (cursor) => ({ ...cursor, revision: cursor.revision + 1 });
      controls.deliver();
    }),
  });
  expect((await f.invoke({}, { readOnly: true })).result).toEqual([]);
  await expect(
    f.supervisor.querySql({
      scope: f.scope,
      tables: ["items"],
      sql: "SELECT * FROM items",
      authorize: f.authorize,
    }),
  ).rejects.toMatchObject({
    name: "DatasetChangedError",
    message: "The Collection changed while dohc read it. Try again.",
  });
});

it(
  "saves, changes and reopens records in a folder nested past 260 characters",
  workerWait,
  async () => {
    // SQLite on Windows refuses a plain path of 252 or more characters.
    const deep = await mkdtemp(join(tmpdir(), "dohc-deep-"));
    cleanups.push(() => rm(deep, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }));
    let workerRoot = deep;
    while (workerRoot.length < 300) workerRoot = join(workerRoot, "a nested folder");
    const searching = source.replace(
      "globalThis.operations = { run(ctx,input) {",
      "$&\n  if(input.find) return ctx.search.fts('items',input.find).map((hit) => hit.id);",
    );
    const f = await fixture({ workerRoot, source: searching });
    await f.invoke({ id: "one", value: "saved" });
    await f.supervisor.migrate(
      migration(f, {
        source: searching.replace(
          "INSERT INTO items VALUES(?,?)",
          "INSERT INTO items(id,value) VALUES(?,?)",
        ),
      }),
    );
    await f.supervisor.close();
    const errors: unknown[] = [];
    const reopened = await createDatasetSupervisor({
      journal: f.journal,
      directory: privateFolder(workerRoot),
      materializationEvents: 1,
      maintenanceStorage: { authorize() {}, account() {} },
      onMaintenanceError: (_scope, error) => errors.push(error),
    });
    cleanups.push(() => reopened.close());
    const read = (input: { find?: string; id?: string; value?: string }) =>
      f.invoke(input, { idempotencyKey: JSON.stringify(input), readOnly: !input.id }, reopened);
    expect((await read({})).result).toEqual([{ id: "one", value: "saved", note: "migrated" }]);
    expect((await read({ find: "saved" })).result).toEqual(["one"]);
    // The search opened a second connection to the records. The next snapshot must still
    // checkpoint them in full (#3705).
    await read({ id: "two", value: "later" });
    const snapshot = () =>
      f.db
        .prepare("SELECT cursor_json FROM dohc_dataset_materializations")
        .all()
        .map((row) => JSON.parse(String(row.cursor_json)).revision);
    await vi.waitFor(() => expect(snapshot()).toEqual([3]), workerWait);
    expect(errors).toEqual([]);
  },
);
