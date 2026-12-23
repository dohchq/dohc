import { createHash } from "node:crypto";
import { privateFolder } from "./private-folder.test-helper";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import { createKeyChangeCorrection } from "./key-changes.ts";
import { createDatasetJournal, type DatasetScope } from "./journal.ts";
import { createDatasetSupervisor } from "./supervisor.ts";
import { createDatasetHost, type DatasetAuthority } from "./dataset-host.ts";
import { readDatasetHistory } from "./dataset-history.ts";
import {
  createDatasetAutomationClaims,
  DATASET_AUTOMATION_CHAIN_STOPPED,
  DATASET_AUTOMATION_RECLAIM_EXHAUSTED,
  type DatasetActor,
  type DatasetAutomationClaim,
  type DatasetAutomationClaims,
  type DatasetChangeClaimFact,
  type DatasetChangeKind,
  type DatasetPressInput,
} from "./dataset-automation-claims.ts";

vi.setConfig({ testTimeout: 30_000 });
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const id = (number: number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const scope = { workspaceId: "workspace", datasetId: id(1) };
const TASKS = id(2),
  STATUS = id(4),
  NOTES = id(5),
  TAGS = id(6),
  BUTTON = id(10);
const ANA = { kind: "owner", userId: "user-ana" } as const,
  BEN = { kind: "named", userId: "user-ben" } as const;
// The executor's hash of the automation a press was checked against.
const CHECKED = digest("collection:tasks#paid as checked");
const authorize = () => {};

function changeOf(claim: DatasetAutomationClaim): DatasetChangeClaimFact {
  if (claim.fact === null || claim.fact.kind === "button")
    throw new Error("This claim holds no change.");
  return claim.fact;
}
function drain(claims: Pick<DatasetAutomationClaims, "next">): DatasetAutomationClaim[] {
  const started: DatasetAutomationClaim[] = [];
  for (let claim = claims.next(scope.workspaceId); claim; claim = claims.next(scope.workspaceId))
    started.push(claim);
  return started;
}
function subscription(
  automationId: string,
  kinds: DatasetChangeKind[],
  fieldIds: string[] | null = null,
  tableId = TASKS,
) {
  return { automationId, tableId, kinds, fieldIds, definitionHash: digest(automationId) };
}
function transactions(db: DatabaseSync) {
  return <T>(run: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
}
// Everything the ledger retains for the dataset, as it charged it.
function retained(db: DatabaseSync): number {
  return [
    "automation_claims",
    "automation_revisions",
    "automation_failure_generations",
    "automation_presses",
    "revision_actors",
  ].reduce(
    (sum, table) =>
      sum +
      Number(
        db
          .prepare(`SELECT coalesce(sum(storage_bytes),0) AS bytes FROM dohc_dataset_${table}`)
          .get()!.bytes,
      ),
    0,
  );
}

// The journal and ledger alone. A commit's changeset comes from a session
// over a copy of the dataset, the way the worker prepares one.
const ledgerSchema =
  "CREATE TABLE tasks(id TEXT PRIMARY KEY NOT NULL,status TEXT NOT NULL,notes TEXT NOT NULL); CREATE TABLE tags(id ANY PRIMARY KEY NOT NULL,name TEXT NOT NULL) STRICT;";
const ledgerDefinition: DatasetDefinition = {
  formatVersion: 1,
  datasetId: scope.datasetId,
  name: "Tasks",
  schemaPath: "tasks/schema.sql",
  operationsPath: "tasks/operations.js",
  tables: [
    {
      tableId: TASKS,
      name: "Tasks",
      sqlName: "tasks",
      primaryKey: "id",
      fields: [
        { fieldId: id(3), name: "ID", sqlColumn: "id", type: "text", required: true, unique: true },
        {
          fieldId: STATUS,
          name: "Status",
          sqlColumn: "status",
          type: "text",
          required: true,
          unique: false,
        },
        {
          fieldId: NOTES,
          name: "Notes",
          sqlColumn: "notes",
          type: "text",
          required: true,
          unique: false,
        },
      ],
    },
    {
      tableId: TAGS,
      name: "Tags",
      sqlName: "tags",
      primaryKey: "id",
      fields: [
        {
          fieldId: id(7),
          name: "ID",
          sqlColumn: "id",
          type: "number",
          required: true,
          unique: true,
        },
        {
          fieldId: id(8),
          name: "Name",
          sqlColumn: "name",
          type: "text",
          required: true,
          unique: false,
        },
      ],
    },
  ],
  operations: [
    {
      operationId: id(9),
      name: "read",
      label: "Read",
      tableId: TASKS,
      kind: "read",
      access: "owner",
      readOnly: true,
      fieldIds: [STATUS],
    },
  ],
};
const ledgerRevision = describeDatasetRevision({
  definition: ledgerDefinition,
  revision: 1,
  schemaSql: ledgerSchema,
  operationSource: "globalThis.operations={};",
});

function ledger() {
  const directory = mkdtempSync(join(tmpdir(), "dohc-automation-claims-"));
  const seed = new DatabaseSync(join(directory, "seed.sqlite"));
  seed.exec(ledgerSchema);
  seed.close();
  const data = new DatabaseSync(":memory:");
  data.exec(ledgerSchema);
  const before = new DatabaseSync(":memory:");
  before.exec(ledgerSchema);
  const columns = Object.fromEntries(
    ["tasks", "tags"].map((table) => [
      table,
      data
        .prepare(`PRAGMA table_info("${table}")`)
        .all()
        .map((column) => String(column.name)),
    ]),
  );
  const keyChanges = createKeyChangeCorrection(data, ["tasks", "tags"], columns);
  const db = new DatabaseSync(join(directory, "host.sqlite"));
  db.exec("PRAGMA journal_mode=WAL;");
  cleanups.push(() => {
    data.close();
    before.close();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const transaction = transactions(db);
  const wakes: Array<{ scope: DatasetScope; failed: boolean; inTransaction: boolean }> = [];
  let clock = 1_000,
    charged = 0;
  const open = () =>
    createDatasetAutomationClaims({
      db,
      transaction,
      nowMs: () => clock,
      account(key, bytes) {
        expect(key).toEqual(scope);
        expect(db.isTransaction).toBe(true);
        charged += bytes;
      },
      wake: (woken, failed) =>
        wakes.push({ scope: woken, failed, inTransaction: db.isTransaction }),
    });
  let claims = open();
  const journal = createDatasetJournal({ db, transaction });
  let cursor = journal.initialize({
    scope,
    hostEpoch: "host-1",
    approvedRevisionHash: ledgerRevision.revisionSha256,
    source: "globalThis.operations={};",
    schemaSql: ledgerSchema,
    definitionJson: JSON.stringify(ledgerRevision),
    checkpoint: readFileSync(join(directory, "seed.sqlite")),
    authorize,
  });
  const recorded: number[] = [];
  function commit(
    sql: string,
    actor: DatasetActor = { kind: "owner" },
    key = `change-${cursor.revision + 1}`,
  ) {
    const session = data.createSession();
    data.exec(sql);
    const changeset = keyChanges.correct(session.changeset(), () => before);
    session.close();
    before.exec(sql);
    const result = journal.commitOperation({
      expected: cursor,
      proposalId: `proposal-${key}`,
      operation: "change",
      callerKey: "caller",
      idempotencyKey: key,
      payloadSha256: digest(key),
      resultJson: "{}",
      changeset,
      changesetSha256: digest(changeset),
      attachedFileIds: [],
      authorize,
      recordCommit: (committed) => {
        recorded.push(committed.cursor.revision);
        return claims.recordCommit({ ...committed, columns, approved: ledgerRevision, actor });
      },
    });
    if (result.kind === "committed") cursor = result.event.cursor;
    return { ...result, changeset };
  }
  return {
    db,
    wakes,
    recorded,
    commit,
    get claims() {
      return claims;
    },
    get charged() {
      return charged;
    },
    get cursor() {
      return cursor;
    },
    reopen() {
      claims = open();
    },
    tick(ms: number) {
      clock += ms;
    },
  };
}

it("claims each changed record once per subscribed automation, by table, change kind, and watched field", async () => {
  const f = ledger();
  f.claims.subscribe(scope, subscription("collection:tasks#status", ["changed"], [STATUS]));
  f.claims.subscribe(scope, subscription("collection:tasks#arrivals", ["added", "removed"]));
  f.claims.subscribe(scope, subscription("collection:tags#new", ["added"], null, TAGS));
  f.commit("INSERT INTO tasks VALUES('a','Open','first'),('b','Open','second')");
  f.commit("UPDATE tasks SET status='Done',notes='seen' WHERE id='a'");
  f.commit("UPDATE tasks SET notes='edited' WHERE id='a'");
  f.commit("DELETE FROM tasks WHERE id='b'");
  expect(f.recorded).toEqual([1, 2, 3, 4]);
  // Claims start in commit order; within a commit, in the changeset's order.
  const started = drain(f.claims);
  expect(started.map((claim) => claim.revision)).toEqual([1, 1, 2, 4]);
  expect(
    started
      .map(
        (claim) =>
          `${claim.revision} ${claim.fact!.kind} ${claim.fact!.recordId} ${claim.automationId}`,
      )
      .sort(),
  ).toEqual([
    "1 added a collection:tasks#arrivals",
    "1 added b collection:tasks#arrivals",
    "2 changed a collection:tasks#status",
    "4 removed b collection:tasks#arrivals",
  ]);
  // A claim carries only the fields its automation watches.
  expect(started[2]).toMatchObject({
    state: "running",
    attempts: 1,
    run: 1,
    depth: 0,
    actor: { kind: "owner" },
    hostEpoch: "host-1",
    fact: { tableId: TASKS, fields: [{ fieldId: STATUS, previous: "Open", next: "Done" }] },
  });
  expect(changeOf(started[0]!).fields.map((field) => field.fieldId)).toEqual([
    id(3),
    STATUS,
    NOTES,
  ]);
  expect(new Set(started.map((claim) => claim.claimId)).size).toBe(started.length);
  expect(f.claims.next(scope.workspaceId)).toBeNull();
  await Promise.resolve();
  expect(f.wakes).toEqual([1, 2, 4].map(() => ({ scope, failed: false, inTransaction: false })));
});

it("fails only the automation run whose record got an equal id", () => {
  const f = ledger();
  f.commit("INSERT INTO tags VALUES(1,'x')");
  f.claims.subscribe(scope, subscription("collection:tags#any", ["added", "removed"], null, TAGS));
  f.claims.subscribe(scope, subscription("collection:tags#new", ["added"], null, TAGS));
  f.claims.subscribe(scope, subscription("collection:tasks#new", ["added"]));
  f.commit(
    "UPDATE tags SET id=1.0,name='y'; INSERT INTO tags VALUES(2,'z'); INSERT INTO tasks VALUES('a','Open','first')",
  );
  expect(f.recorded).toEqual([1, 2]);
  expect(
    drain(f.claims)
      .map((claim) => `${claim.automationId} ${changeOf(claim).recordId}`)
      .sort(),
  ).toEqual([
    "collection:tags#any 2",
    "collection:tags#new 1",
    "collection:tags#new 2",
    "collection:tasks#new a",
  ]);
  expect(
    f.db
      .prepare(
        "SELECT automation_id,error FROM dohc_dataset_automation_claims WHERE state='failed'",
      )
      .all(),
  ).toEqual([
    {
      automation_id: "collection:tags#any",
      error: expect.stringContaining("a new ID that reads the same as its old one"),
    },
  ]);
});

it("never claims an automation's own commit, records it for History, and stops the chain at depth 4", async () => {
  const f = ledger();
  f.claims.subscribe(scope, subscription("collection:tasks#a", ["added"]));
  f.claims.subscribe(scope, subscription("collection:tasks#b", ["added"]));
  f.commit("INSERT INTO tasks VALUES('a','Open','')", {
    kind: "automation",
    automationId: "collection:tasks#a",
    depth: 1,
  });
  const [claim, ...rest] = drain(f.claims);
  expect(rest).toEqual([]);
  expect(claim).toMatchObject({
    automationId: "collection:tasks#b",
    depth: 1,
    actor: { kind: "automation", automationId: "collection:tasks#a", depth: 1 },
  });
  f.commit("INSERT INTO tasks VALUES('b','Open','')", {
    kind: "automation",
    automationId: "collection:tasks#b",
    depth: 4,
  });
  expect(f.claims.next(scope.workspaceId)).toBeNull();
  const stopped = f.db
    .prepare(
      "SELECT claim_id,automation_id,state,attempts,error FROM dohc_dataset_automation_claims WHERE revision=2",
    )
    .get()!;
  expect(stopped).toMatchObject({
    automation_id: "collection:tasks#a",
    state: "failed",
    attempts: 0,
    error: DATASET_AUTOMATION_CHAIN_STOPPED,
  });
  expect(() =>
    f.claims.retry({ workspaceId: scope.workspaceId, claimId: String(stopped.claim_id) }),
  ).toThrow("cannot run again");
  expect(
    f.db
      .prepare(
        "SELECT revision,automation_id,depth FROM dohc_dataset_automation_revisions ORDER BY revision",
      )
      .all(),
  ).toEqual([
    { revision: 1, automation_id: "collection:tasks#a", depth: 1 },
    { revision: 2, automation_id: "collection:tasks#b", depth: 4 },
  ]);
  // The stop's wake says it made a failure, so its notice goes out without waiting for another change.
  await Promise.resolve();
  expect(f.wakes.map((wake) => wake.failed)).toEqual([false, true]);
  expect(f.claims.failures(scope.workspaceId)).toMatchObject([
    {
      automationId: "collection:tasks#a",
      neverStarted: true,
      chainStopped: true,
      error: DATASET_AUTOMATION_CHAIN_STOPPED,
    },
  ]);
});

it("claims a webhook's change at its delivery's depth, stops the chain at depth 4, and names the webhook in History", () => {
  const f = ledger();
  f.claims.subscribe(scope, subscription("collection:tasks#a", ["added"]));
  const webhook = { kind: "webhook" as const, webhookId: "whk_1" };
  f.commit("INSERT INTO tasks VALUES('a','Open','')", { ...webhook, depth: 3 });
  expect(drain(f.claims).map((claim) => [claim.depth, claim.actor])).toEqual([
    [3, { ...webhook, depth: 3 }],
  ]);
  f.commit("INSERT INTO tasks VALUES('b','Open','')", { ...webhook, depth: 4 });
  expect(f.claims.next(scope.workspaceId)).toBeNull();
  expect(
    f.db.prepare("SELECT state,error FROM dohc_dataset_automation_claims WHERE revision=2").get(),
  ).toEqual({ state: "failed", error: DATASET_AUTOMATION_CHAIN_STOPPED });
  expect(
    readDatasetHistory(f.db, scope, undefined, Number.MAX_SAFE_INTEGER, 50).entries.map(
      (entry) => entry.actor,
    ),
  ).toEqual([webhook, webhook]);
  expect(f.charged).toBe(retained(f.db));
});

it("requeues a claim a dead process left running, and fails it once it died at the attempt cap", () => {
  const f = ledger();
  f.claims.subscribe(scope, subscription("collection:tasks#a", ["added"]));
  f.commit("INSERT INTO tasks VALUES('a','Open','')");
  const first = f.claims.next(scope.workspaceId)!;
  f.reopen();
  expect(() => f.claims.settle(first, { state: "done" })).toThrow("no longer current");
  const second = f.claims.next(scope.workspaceId)!;
  expect(second).toMatchObject({ claimId: first.claimId, attempts: 2, run: 1 });
  f.reopen();
  expect(f.claims.next(scope.workspaceId)).toBeNull();
  expect(f.db.prepare("SELECT state,error FROM dohc_dataset_automation_claims").get()).toEqual({
    state: "failed",
    error: DATASET_AUTOMATION_RECLAIM_EXHAUSTED,
  });
  expect(f.claims.retry(second)).toMatchObject({ state: "pending", run: 2, error: null });
  expect(f.charged).toBe(retained(f.db));
});

// The press as its window asked for it, as main hashes it.
const request = (...asked: unknown[]) => digest(JSON.stringify(asked));
function presses(f: ReturnType<typeof ledger>) {
  return (
    pressId: string,
    recordId: string | number = "a",
    presser: DatasetPressInput["presser"] = ANA,
    automationId = "collection:tasks#paid",
  ) =>
    f.claims.press({
      cursor: f.cursor,
      pressId,
      automationId,
      definitionHash: CHECKED,
      tableId: TASKS,
      fieldId: BUTTON,
      recordId,
      presser,
      request: request(recordId, presser, automationId),
    });
}

it("claims a press for the person who pressed, answers the same press sent again, and runs a button once per record", () => {
  const f = ledger();
  const press = presses(f);
  f.commit("INSERT INTO tasks VALUES('a','Open','')");
  const first = press("press-1");
  expect(first).toMatchObject({
    kind: "claimed",
    claim: {
      automationId: "collection:tasks#paid",
      state: "pending",
      depth: 0,
      attempts: 0,
      run: 1,
      hostEpoch: "host-1",
      revision: 1,
      fact: {
        kind: "button",
        datasetId: scope.datasetId,
        tableId: TASKS,
        recordId: "a",
        fieldId: BUTTON,
        definitionHash: CHECKED,
      },
      actor: ANA,
    },
  });
  if (first.kind === "busy") throw new Error("The first press ran.");
  // The press sent again, and a double click, answer the one claim.
  expect(press("press-1")).toEqual({ kind: "joined", claim: first.claim });
  expect(press("press-2")).toEqual({ kind: "joined", claim: first.claim });
  // Someone else's press gets no claim while it runs for Ana, and neither does a press of another automation the button now runs.
  expect(press("press-3", "a", BEN)).toEqual({ kind: "busy" });
  expect(press("press-9", "a", ANA, "collection:tasks#settle")).toEqual({ kind: "busy" });
  expect(f.claims.pressed(scope.workspaceId, "press-3")).toBeNull();
  // Another button on the record runs on its own.
  expect(
    f.claims.press({
      cursor: f.cursor,
      pressId: "press-8",
      automationId: "collection:tasks#paid",
      definitionHash: CHECKED,
      tableId: TASKS,
      fieldId: id(11),
      recordId: "a",
      presser: BEN,
      request: request("refund", BEN),
    }),
  ).toMatchObject({ kind: "claimed" });
  // Another record runs on its own, and a number is not its text.
  const numbered = press("press-4", 1),
    text = press("press-5", "1");
  expect([numbered.kind, text.kind]).toEqual(["claimed", "claimed"]);
  // A press id names one press.
  expect(() => press("press-1", "b")).toThrow("already names another press");
  expect(() => press("press-2", "a", BEN)).toThrow("already names another press");
  expect(() => press("press-6", { id: 1 } as unknown as string)).toThrow(
    "Invalid automation record",
  );
  expect(() =>
    f.claims.press({
      cursor: f.cursor,
      pressId: "press-10",
      automationId: "collection:tasks#paid",
      definitionHash: "edited",
      tableId: TASKS,
      fieldId: BUTTON,
      recordId: "c",
      presser: ANA,
      request: request("c", ANA),
    }),
  ).toThrow("definition hash");
  // The same request sent again answers its press, whatever its button or automation resolves to now.
  expect(
    f.claims.press({
      cursor: f.cursor,
      pressId: "press-1",
      automationId: "collection:tasks#renamed",
      definitionHash: CHECKED,
      tableId: TAGS,
      fieldId: id(11),
      recordId: "z",
      presser: ANA,
      request: request("a", ANA, "collection:tasks#paid"),
    }),
  ).toEqual({ kind: "joined", claim: first.claim });
  // Once the run settles, a new press runs again, and the settled press still answers its claim.
  for (const started of drain(f.claims)) f.claims.settle(started, { state: "done" });
  expect(f.claims.pressed(scope.workspaceId, "press-2")).toMatchObject({
    claim: { claimId: first.claim.claimId, state: "done" },
    request: request("a", ANA, "collection:tasks#paid"),
  });
  expect(press("press-1")).toMatchObject({
    kind: "joined",
    claim: { claimId: first.claim.claimId, state: "done" },
  });
  const again = press("press-7", "a", BEN);
  expect(again).toMatchObject({ kind: "claimed", claim: { actor: BEN, state: "pending" } });
  expect(again.kind !== "busy" && again.claim.claimId).not.toBe(first.claim.claimId);
  expect(f.charged).toBe(retained(f.db));
});

// The whole host, with a real worker: the actor comes from the context, and
// only a new commit claims.
const hostSource = `globalThis.operations={
  create(ctx,input){ctx.db.execute('INSERT INTO items VALUES(?,?)',[ctx.requestId,input.value]);return {id:ctx.requestId};},
  read(ctx){return ctx.db.query('SELECT id,value FROM items ORDER BY id');}
};`;
const ITEMS = id(12),
  CREATE = id(15),
  READ = id(16),
  WELCOME = id(17);
const hostDefinition: DatasetDefinition = {
  formatVersion: 1,
  datasetId: scope.datasetId,
  name: "Sign-ups",
  schemaPath: "signups/schema.sql",
  operationsPath: "signups/operations.js",
  tables: [
    {
      tableId: ITEMS,
      name: "Items",
      sqlName: "items",
      primaryKey: "id",
      fields: [
        {
          fieldId: id(13),
          name: "ID",
          sqlColumn: "id",
          type: "text",
          required: true,
          unique: true,
        },
        {
          fieldId: id(14),
          name: "Value",
          sqlColumn: "value",
          type: "text",
          required: true,
          unique: false,
        },
        { fieldId: WELCOME, name: "Welcome", type: "button" },
      ],
    },
  ],
  operations: [
    {
      operationId: CREATE,
      name: "create",
      label: "Sign up",
      tableId: ITEMS,
      kind: "create",
      access: "link",
      readOnly: false,
      fieldIds: [id(14)],
    },
    {
      operationId: READ,
      name: "read",
      label: "Read",
      tableId: ITEMS,
      kind: "read",
      access: "owner",
      readOnly: true,
      fieldIds: [id(13), id(14)],
    },
  ],
};
// A context names the authority resolveAuthority returns: the owner, a link
// visitor, an automation at a depth, or an exact authority to probe the host with.
type Context =
  | "owner"
  | "visitor"
  | { automationId: string; depth: number; visitor?: true }
  | { authority: DatasetAuthority };

const hostSchema = "CREATE TABLE items(id TEXT PRIMARY KEY NOT NULL,value TEXT NOT NULL);";
async function host(operationSource = hostSource, definition = hostDefinition) {
  const revision = describeDatasetRevision({
    definition,
    revision: 1,
    schemaSql: hostSchema,
    operationSource,
  });
  const directory = mkdtempSync(join(tmpdir(), "dohc-automation-host-"));
  const db = new DatabaseSync(join(directory, "host.sqlite"));
  db.exec("PRAGMA journal_mode=WAL;");
  const transaction = transactions(db);
  const journal = createDatasetJournal({ db, transaction });
  let supervisor = await createDatasetSupervisor({
    journal,
    directory: privateFolder(join(directory, "workers")),
  });
  const wakes: DatasetScope[] = [],
    storage = { bytes: 0, limit: Number.POSITIVE_INFINITY };
  cleanups.push(async () => {
    await supervisor.close();
    db.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
  });
  const visitor = { kind: "link" as const, principalId: "visitor", grantId: "public-link" };
  const create = () =>
    createDatasetHost<Context>({
      db,
      transaction,
      journal,
      supervisor,
      wakeAutomations: (woken) => wakes.push(woken),
      accountAutomations(allocation) {
        if (storage.bytes + allocation.bytes > storage.limit)
          throw new Error("Collection storage is full.");
        storage.bytes += allocation.bytes;
      },
      resolveAuthority(context, request) {
        if (context === "owner")
          return { caller: { kind: "owner", userId: "owner" }, principalKey: "owner" };
        if (context === "visitor")
          return {
            caller: visitor,
            principalKey: "visitor",
            ...(request.access.kind === "app" ? { appId: request.access.appId } : {}),
          };
        if ("authority" in context) return context.authority;
        return {
          caller: context.visitor
            ? visitor
            : { kind: "automation", automationId: context.automationId },
          principalKey: `automation:${context.automationId}`,
          chainDepth: context.depth,
          ...(request.access.kind === "app" ? { appId: request.access.appId } : {}),
        };
      },
    });
  let current = create();
  await current.activate("owner", {
    workspaceId: scope.workspaceId,
    revision,
    schemaSql: hostSchema,
    operationSource,
  });
  const invoke = (context: Context, operationId: string, idempotencyKey: string, appId?: string) =>
    current.invoke(context, {
      ...scope,
      revision: 1,
      revisionSha256: revision.revisionSha256,
      operationId,
      input: operationId === CREATE ? { value: idempotencyKey } : {},
      idempotencyKey,
      ...(appId ? { access: { kind: "app" as const, appId } } : {}),
    });
  return {
    db,
    journal,
    wakes,
    storage,
    invoke,
    revision,
    get host() {
      return current;
    },
    get claims() {
      return current.automationClaims;
    },
    async restart() {
      await supervisor.close();
      supervisor = await createDatasetSupervisor({
        journal,
        directory: privateFolder(join(directory, "workers")),
      });
      current = create();
    },
  };
}

it("rolls a commit back when its claims cannot be kept, and the next write still lands", async () => {
  const f = await host();
  f.claims.subscribe(scope, subscription("collection:signups#welcome", ["added"], null, ITEMS));
  f.storage.limit = 0;
  await expect(f.invoke("owner", CREATE, "refused")).rejects.toThrow("Collection storage is full.");
  expect(f.db.prepare("SELECT count(*) AS count FROM dohc_dataset_events").get()).toEqual({
    count: 0,
  });
  f.storage.limit = Number.POSITIVE_INFINITY;
  await f.invoke("owner", CREATE, "kept");
  expect(await f.invoke("owner", READ, "read-1")).toMatchObject({ result: [{ value: "kept" }] });
  expect(drain(f.claims).map((claim) => [claim.revision, changeOf(claim).fields[1]!.next])).toEqual(
    [[1, "kept"]],
  );
});

it("takes an automation's identity from its context, and grants it no owner administration", async () => {
  const f = await host();
  f.claims.subscribe(scope, subscription("collection:signups#a", ["added"], null, ITEMS));
  f.claims.subscribe(scope, subscription("collection:signups#b", ["added"], null, ITEMS));
  await f.invoke({ automationId: "collection:signups#a", depth: 2 }, CREATE, "step-1");
  expect(drain(f.claims).map((claim) => [claim.automationId, claim.depth, claim.actor])).toEqual([
    [
      "collection:signups#b",
      2,
      { kind: "automation", automationId: "collection:signups#a", depth: 2 },
    ],
  ]);
  // History names the automation behind its change, and only that change.
  await f.invoke("owner", CREATE, "by-hand");
  expect(f.host.history("owner", scope).entries.map((entry) => entry.automation ?? null)).toEqual([
    null,
    { automationId: "collection:signups#a", depth: 2 },
  ]);
  await expect(
    f.invoke({ automationId: "collection:signups#a", depth: 1, visitor: true }, CREATE, "step-2"),
  ).rejects.toThrow("You do not have access to this Collection.");
  await expect(
    f.invoke({ automationId: "collection:signups#a", depth: 5 }, CREATE, "step-3"),
  ).rejects.toThrow("You do not have access to this Collection.");
  expect(() => f.host.lifecycle({ automationId: "collection:signups#a", depth: 1 }, scope)).toThrow(
    "You do not have access to this Collection.",
  );
  expect(f.storage.bytes).toBe(retained(f.db));
});

it("refuses an automation through an app, and a chain depth that is missing, out of range, or on another caller", async () => {
  const f = await host();
  f.host.setBinding("owner", {
    ...scope,
    appId: "form",
    binding: {
      kind: "dataset",
      datasetId: scope.datasetId,
      revision: 1,
      revisionSha256: f.revision.revisionSha256,
      operationIds: [CREATE],
    },
  });
  // The binding admits a link visitor, so only the automation guard refuses the automation.
  expect(await f.invoke("visitor", CREATE, "visitor", "form")).toMatchObject({ replayed: false });
  await expect(
    f.invoke({ automationId: "collection:signups#a", depth: 1 }, CREATE, "as-app", "form"),
  ).rejects.toThrow("You do not have access to this Collection.");
  const automation = { kind: "automation" as const, automationId: "collection:signups#a" };
  const refused: DatasetAuthority[] = [
    { caller: automation, principalKey: "automation" },
    { caller: automation, principalKey: "automation", chainDepth: 0 },
    { caller: automation, principalKey: "automation", chainDepth: 1.5 },
    { caller: { kind: "owner", userId: "owner" }, principalKey: "owner", chainDepth: 1 },
    {
      caller: { kind: "named", userId: "ana", grantId: "grant", access: "edit", helper: true },
      principalKey: "ana",
      chainDepth: 1,
    },
  ];
  for (const [index, authority] of refused.entries()) {
    await expect(f.invoke({ authority }, CREATE, `depth-${index}`)).rejects.toThrow(
      "You do not have access to this Collection.",
    );
  }
  // Owner administration refuses it at every depth it may write at.
  const context = { automationId: "collection:signups#a", depth: 1 };
  expect(() => f.host.permissions(context, scope)).toThrow(
    "You do not have access to this Collection.",
  );
  expect(() => f.host.approvedArtifacts(context, scope)).toThrow(
    "You do not have access to this Collection.",
  );
  expect(() => f.host.setBinding(context, { ...scope, appId: "other", binding: null })).toThrow(
    "You do not have access to this Collection.",
  );
});

it("uses the active button partial index and preserves typed equality, lone surrogates, and retry exclusion", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const tx = <T>(run: () => T) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const value = run();
        db.exec("COMMIT");
        return value;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    };
    const claims = createDatasetAutomationClaims({ db, transaction: tx, account() {} });
    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT claim_id FROM dohc_dataset_automation_claims
        WHERE workspace_id=?1 AND dataset_id=?2 AND table_id=?3
          AND state IN('pending','running')
          AND json_extract(fact,'$.kind')='button'
          AND json_extract(fact,'$.fieldId')=json_extract(?4,'$.fieldId')
          AND json_extract(fact,'$.recordId')=json_extract(?4,'$.recordId')`,
      )
      .all(
        scope.workspaceId,
        scope.datasetId,
        ITEMS,
        JSON.stringify({ kind: "button", fieldId: "btn", recordId: "5" }),
      )
      .map((row) => String(row.detail));
    expect(
      plan.some((line) => line.includes("dohc_dataset_automation_claims_active_buttons")),
    ).toBe(true);

    // Seed a NULL-fact failed row to verify partial index ignores it safely.
    const now = Date.now();
    db.prepare(
      "INSERT INTO dohc_dataset_automation_claims VALUES(?,?,?,?,?,?,?,?,NULL,?,0,'failed',0,1,'err',?,?,256)",
    ).run(
      "null-fact-claim",
      scope.workspaceId,
      scope.datasetId,
      "auto-null",
      "host",
      999,
      ITEMS,
      "rec-null",
      JSON.stringify({ kind: "owner", userId: "owner" }),
      now,
      now,
    );

    const cursor = { ...scope, hostEpoch: "host", revision: 1 };
    const ownerPresser = { kind: "owner" as const, userId: "owner" };
    const otherPresser = { kind: "named" as const, userId: "other" };
    const defHash = "a".repeat(64);
    const reqHash = (label: string) => label.padEnd(64, "0").slice(0, 64);

    // Number 5 and string "5" are distinct record IDs.
    const numPress = claims.press({
      cursor,
      pressId: "p-num-5",
      request: reqHash("1"),
      automationId: "auto-a",
      definitionHash: defHash,
      tableId: ITEMS,
      fieldId: "btn",
      recordId: 5,
      presser: ownerPresser,
    });
    expect(numPress.kind).toBe("claimed");

    const strPress = claims.press({
      cursor,
      pressId: "p-str-5",
      request: reqHash("2"),
      automationId: "auto-a",
      definitionHash: defHash,
      tableId: ITEMS,
      fieldId: "btn",
      recordId: "5",
      presser: ownerPresser,
    });
    expect(strPress.kind).toBe("claimed");
    if (numPress.kind !== "busy" && strPress.kind !== "busy") {
      expect(strPress.claim.claimId).not.toBe(numPress.claim.claimId);
    }

    // Same owner joins active number 5; different presser or different automation sees busy.
    const joined = claims.press({
      cursor,
      pressId: "p-num-5-again",
      request: reqHash("3"),
      automationId: "auto-a",
      definitionHash: defHash,
      tableId: ITEMS,
      fieldId: "btn",
      recordId: 5,
      presser: ownerPresser,
    });
    expect(joined.kind).toBe("joined");
    expect(
      claims.press({
        cursor,
        pressId: "p-num-5-busy",
        request: reqHash("4"),
        automationId: "auto-b",
        definitionHash: defHash,
        tableId: ITEMS,
        fieldId: "btn",
        recordId: 5,
        presser: ownerPresser,
      }),
    ).toEqual({ kind: "busy" });
    expect(
      claims.press({
        cursor,
        pressId: "p-num-5-other-user",
        request: reqHash("5"),
        automationId: "auto-a",
        definitionHash: defHash,
        tableId: ITEMS,
        fieldId: "btn",
        recordId: 5,
        presser: otherPresser,
      }),
    ).toEqual({ kind: "busy" });

    // MAX_SAFE_INTEGER and lone UTF-16 surrogates deduplicate properly.
    const maxInt1 = claims.press({
      cursor,
      pressId: "p-max-1",
      request: reqHash("6"),
      automationId: "auto-a",
      definitionHash: defHash,
      tableId: ITEMS,
      fieldId: "btn",
      recordId: Number.MAX_SAFE_INTEGER,
      presser: ownerPresser,
    });
    const maxInt2 = claims.press({
      cursor,
      pressId: "p-max-2",
      request: reqHash("7"),
      automationId: "auto-a",
      definitionHash: defHash,
      tableId: ITEMS,
      fieldId: "btn",
      recordId: Number.MAX_SAFE_INTEGER,
      presser: ownerPresser,
    });
    expect(maxInt1.kind).toBe("claimed");
    expect(maxInt2.kind).toBe("joined");

    const surr1 = claims.press({
      cursor,
      pressId: "p-surr-1",
      request: reqHash("8"),
      automationId: "auto-a",
      definitionHash: defHash,
      tableId: ITEMS,
      fieldId: "f\uD800",
      recordId: "r\uD800",
      presser: ownerPresser,
    });
    const surr2 = claims.press({
      cursor,
      pressId: "p-surr-2",
      request: reqHash("9"),
      automationId: "auto-a",
      definitionHash: defHash,
      tableId: ITEMS,
      fieldId: "f\uD800",
      recordId: "r\uD800",
      presser: ownerPresser,
    });
    expect(surr1.kind).toBe("claimed");
    expect(surr2.kind).toBe("joined");

    // Retry succeeds when the claim itself failed and no other active claim exists for that button+record.
    const started = claims.next(scope.workspaceId)!;
    expect(started.claimId).toBe(numPress.kind !== "busy" ? numPress.claim.claimId : "");
    claims.settle(started, { state: "failed", error: "transient" });
    const retried = claims.retry({ workspaceId: scope.workspaceId, claimId: started.claimId });
    expect(retried.state).toBe("pending");
    expect(retried.run).toBe(2);
  } finally {
    db.close();
  }
});
