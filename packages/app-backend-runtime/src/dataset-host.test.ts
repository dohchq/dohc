import { transactions } from "./transaction.test-helper";
import { privateFolder } from "./private-folder.test-helper";
import {
  completeDatasetOperations,
  generateDatasetOperations,
} from "@dohc/security-contract/dataset-operations";
import { generateDatasetSchema } from "@dohc/security-contract/dataset-schema";
import type { JsonValue } from "./protocol.js";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import {
  describeDatasetRevision,
  operationSourceToApprove,
} from "@dohc/security-contract/dataset-artifacts";
import { parseDatasetDefinition, type DatasetDefinition } from "@dohc/security-contract/dataset";
import { createDatasetJournal } from "./journal.ts";
import { createDatasetSupervisor } from "./supervisor.ts";
import {
  createDatasetHost,
  DatasetHostError,
  datasetRevisionsCompatibleWithSources,
  hasGeneratedDatasetSchema,
  type DatasetAuthority,
  type DatasetHostOptions,
} from "./dataset-host.ts";
import { createDatasetAttempts } from "./dataset-attempts.ts";
import { recoveryManifestSha256 } from "./recovery.ts";
import { parseRecoveryJournalRecord } from "./recovery-record.ts";
import { updateOnlyProposal } from "./persistent-protocol.ts";
import { decodeChangeset } from "./dataset-change-facts.ts";
import { compileDatasetOperations } from "./dataset-compiler.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const id = (number: number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const schemaSql =
  "CREATE TABLE items(id TEXT PRIMARY KEY NOT NULL,value TEXT NOT NULL,secret TEXT NOT NULL);";
const operationSource = `globalThis.operations={
  create(ctx,input){ctx.db.execute('INSERT INTO items VALUES(?,?,?)',[ctx.requestId,input.value,'private']);return {accepted:true};},
  read(ctx){return ctx.db.query('SELECT id,value FROM items ORDER BY id');},
  edit(ctx,input){ctx.db.execute('UPDATE items SET value=? WHERE id=?',[input.value,input.id]);return {changed:true};},
  privateRead(ctx){return ctx.db.query('SELECT * FROM items');}
};`;
const definition: DatasetDefinition = {
  formatVersion: 1,
  datasetId: id(1),
  name: "Orders",
  schemaPath: "orders/schema.sql",
  operationsPath: "orders/operations.js",
  tables: [
    {
      tableId: id(2),
      name: "Items",
      sqlName: "items",
      primaryKey: "id",
      fields: [
        { fieldId: id(3), name: "ID", sqlColumn: "id", type: "text", required: true, unique: true },
        {
          fieldId: id(4),
          name: "Value",
          sqlColumn: "value",
          type: "text",
          required: true,
          unique: false,
        },
        {
          fieldId: id(5),
          name: "Secret",
          sqlColumn: "secret",
          type: "text",
          required: true,
          unique: false,
        },
      ],
    },
  ],
  operations: [
    {
      operationId: id(6),
      name: "create",
      label: "Submit",
      tableId: id(2),
      kind: "create",
      access: "link",
      readOnly: false,
      fieldIds: [id(4)],
    },
    {
      operationId: id(7),
      name: "read",
      label: "Read",
      tableId: id(2),
      kind: "read",
      access: "helper",
      readOnly: true,
      fieldIds: [id(3), id(4)],
    },
    {
      operationId: id(8),
      name: "edit",
      label: "Edit",
      tableId: id(2),
      kind: "edit",
      access: "helper",
      readOnly: false,
      fieldIds: [id(4)],
    },
    {
      operationId: id(9),
      name: "privateRead",
      label: "Private read",
      tableId: id(2),
      kind: "read",
      access: "owner",
      readOnly: true,
      fieldIds: [id(3), id(4), id(5)],
    },
  ],
};
const prepared = {
  revision: describeDatasetRevision({ definition, revision: 1, schemaSql, operationSource }),
  schemaSql,
  operationSource,
};
const scope = { workspaceId: "workspace", datasetId: id(1) };

it("rechecks a trusted automation's presser ceiling before commit and before an idempotent replay", async () => {
  let allowed = true,
    revokeBeforeCommit = false;
  const f = await fixture({
    resolveAuthority(context) {
      return context === "owner"
        ? { principalKey: "owner", caller: { kind: "owner", userId: "owner" } }
        : {
            principalKey: "automation",
            caller: { kind: "automation", automationId: "collection:source#button" },
            chainDepth: 1,
            authorizeOperation(datasetId, operationId) {
              if (!allowed || datasetId !== id(1) || operationId !== id(6))
                throw Error("presser revoked");
            },
          };
    },
    operationResources() {
      if (revokeBeforeCommit) allowed = false;
      return {};
    },
  });
  await f.activate();
  const input = {
    ...scope,
    revision: 1,
    revisionSha256: prepared.revision.revisionSha256,
    operationId: id(6),
    input: { value: "Button" },
    idempotencyKey: "shared-press",
  };
  revokeBeforeCommit = true;
  await expect(f.host.invoke("helper", input)).rejects.toThrow("presser revoked");
  revokeBeforeCommit = false;
  allowed = true;
  expect(await f.host.invoke("helper", input)).toMatchObject({ replayed: false });
  allowed = false;
  await expect(f.host.invoke("helper", input)).rejects.toThrow("presser revoked");
});
const hookDefinition: DatasetDefinition = {
  ...definition,
  operations: [
    ...definition.operations,
    ...(["webhook", "link", "owner"] as const).map((access, index) => ({
      operationId: id(10 + index),
      name: `${access}Hook`,
      label: "Hook",
      tableId: id(2),
      kind: "action" as const,
      access,
      readOnly: false,
      fieldIds: [],
    })),
  ],
};
const source = operationSource.replace(
  "globalThis.operations={",
  `globalThis.operations={
webhookHook(ctx,input){ctx.db.execute('INSERT INTO items VALUES(?,?,?)',[ctx.requestId,input.value,'hook']);return {caller:ctx.caller};},
linkHook(){return {};},
ownerHook(){return {};},`,
);
const revision = describeDatasetRevision({
  definition: hookDefinition,
  revision: 1,
  schemaSql,
  operationSource: source,
});

it("names the tables a change touched only when asked, and none for a change that touched none", async () => {
  const f = await fixture({
    resolveAuthority: () => ({
      principalKey: "owner",
      caller: { kind: "owner", userId: "owner" },
    }),
  });
  await f.host.activate("owner", {
    workspaceId: scope.workspaceId,
    revision,
    schemaSql,
    operationSource: source,
  });
  for (const [operationId, key] of [
    [id(6), "adds"],
    [id(12), "changes nothing"],
  ] as const)
    await f.host.invoke("owner", {
      ...scope,
      revision: 1,
      revisionSha256: revision.revisionSha256,
      operationId,
      input: { value: key },
      idempotencyKey: key,
    });
  expect(
    f.host.history("owner", { ...scope, tables: true }).entries.map(({ tableIds }) => tableIds),
  ).toEqual([[], [id(2)]]);
  expect(f.host.history("owner", scope).entries.map(({ tableIds }) => tableIds)).toEqual([
    undefined,
    undefined,
  ]);
});

it("runs only the one webhook action its ceiling names, as the webhook, and never for an app, a link, or a member", async () => {
  const webhook = { kind: "webhook" as const, webhookId: "whk_1" };
  const allowed: DatasetAuthority = {
    caller: webhook,
    principalKey: "webhook",
    chainDepth: 0,
    operationCeiling: { operationIds: [id(10)] },
  };
  let authority = allowed;
  const f = await fixture({
    resolveAuthority: (context) =>
      context === "owner"
        ? { principalKey: "owner", caller: { kind: "owner", userId: "owner" } }
        : authority,
  });
  await f.host.activate("owner", {
    workspaceId: scope.workspaceId,
    revision,
    schemaSql,
    operationSource: source,
  });
  const run = (operationId: string, key: string, appId?: string) =>
    f.host.invoke("helper", {
      ...scope,
      revision: 1,
      revisionSha256: revision.revisionSha256,
      operationId,
      input: { value: key },
      idempotencyKey: key,
      ...(appId ? { access: { kind: "app" as const, appId } } : {}),
    });
  expect(await run(id(10), "delivery-1")).toMatchObject({
    replayed: false,
    result: { caller: webhook },
  });
  expect(f.host.history("owner", scope).entries[0]).toMatchObject({ actor: webhook });
  for (const operationId of [id(6), id(7), id(8), id(9), id(11), id(12)])
    await expect(run(operationId, `other-${operationId}`)).rejects.toThrow(
      "You do not have access to this Collection.",
    );
  for (const [index, refused] of [
    { ...allowed, operationCeiling: { operationIds: [id(11)] } },
    { ...allowed, operationCeiling: { operationIds: [id(10), id(11)] } },
    { ...allowed, operationCeiling: undefined },
    { ...allowed, chainDepth: undefined },
    { ...allowed, chainDepth: 5 },
    { ...allowed, appId: "form" },
  ].entries()) {
    authority = refused;
    const operationId = refused.operationCeiling?.operationIds?.[0] ?? id(10);
    await expect(run(operationId, `refused-${index}`)).rejects.toThrow(
      "You do not have access to this Collection.",
    );
  }
  authority = { ...allowed, appId: "form" };
  await expect(run(id(10), "as-app", "form")).rejects.toThrow(
    "You do not have access to this Collection.",
  );
  const named = (operationIds: string[]) => ({
    kind: "dataset" as const,
    datasetId: id(1),
    revision: 1,
    revisionSha256: revision.revisionSha256,
    operationIds,
  });
  expect(() =>
    f.host.setBinding("owner", { ...scope, appId: "form", binding: named([id(10)]) }),
  ).toThrow("webhook action");
  expect(() =>
    f.host.setDataGrant("owner", {
      ...scope,
      principalKey: "helper",
      grant: {
        revision: 1,
        revisionSha256: revision.revisionSha256,
        operationIds: [id(10)],
        discover: true,
      },
    }),
  ).toThrow("webhook action");
  const archive = await f.host.exportRecovery("owner", scope);
  try {
    const target = await fixture();
    const transfer = {
      ...scope,
      transferId: "webhook-backup",
      manifestSha256: recoveryManifestSha256(archive.manifest, { maxTotalBytes: 16 * 1024 * 1024 }),
      sourceCursor: archive.manifest.cursor,
    };
    await target.host.importRecovery("owner", { ...transfer, stream: archive.stream() });
    await target.host.claimRecovery("owner", { ...transfer, oldHostStopped: true });
    expect(target.host.history("owner", scope).entries).toMatchObject([
      { by: { kind: "webhook", name: "Webhook · From recovery file" } },
    ]);
  } finally {
    await archive.dispose();
  }
});
it("never lets a link or named caller discover or run a webhook action", async () => {
  const f = await fixture({
    resolveAuthority: (context, request) =>
      context === "owner"
        ? { principalKey: "owner", caller: { kind: "owner", userId: "owner" } }
        : {
            principalKey: context,
            ...(request.access.kind === "app" ? { appId: "form" } : {}),
            caller:
              context === "helper"
                ? {
                    kind: "named",
                    userId: "helper",
                    grantId: "member",
                    access: "edit",
                    helper: true,
                  }
                : { kind: "link", principalId: "friend", grantId: "public-link" },
          },
  });
  await f.host.activate("owner", {
    workspaceId: scope.workspaceId,
    revision,
    schemaSql,
    operationSource: source,
  });
  f.host.setBinding("owner", {
    ...scope,
    appId: "form",
    binding: {
      kind: "dataset",
      datasetId: id(1),
      revision: 1,
      revisionSha256: revision.revisionSha256,
      operationIds: [id(11)],
    },
  });
  for (const context of ["helper", "friend"] as const) {
    f.host.setDataGrant("owner", {
      ...scope,
      principalKey: context,
      grant: {
        revision: 1,
        revisionSha256: revision.revisionSha256,
        operationIds: [id(11)],
        discover: true,
      },
    });
    const app = { kind: "app" as const, appId: "form" };
    expect(
      f.host.describe(context, scope).operations.map((operation) => operation.operationId),
    ).toEqual([id(11)]);
    for (const access of [undefined, app])
      await expect(
        f.host.invoke(context, {
          ...scope,
          revision: 1,
          revisionSha256: revision.revisionSha256,
          operationId: id(10),
          input: { value: context },
          idempotencyKey: `${context}-${access?.kind ?? "data"}`,
          ...(access ? { access } : {}),
        }),
      ).rejects.toThrow("You do not have access to this Collection.");
  }
  expect(f.host.history("owner", scope).entries).toEqual([]);
});
type Context = "owner" | "helper" | "friend";
async function fixture(
  overrides: Partial<DatasetHostOptions<Context>> = {},
  maxWorkers?: number,
  reopen?: string,
) {
  const directory = reopen ?? (await mkdtemp(join(tmpdir(), "dohc-dataset-host-")));
  if (!reopen)
    cleanups.push(() =>
      rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }),
    );
  const db = new DatabaseSync(join(directory, "host.sqlite"));
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
  if (!reopen)
    db.exec(
      "BEGIN IMMEDIATE; CREATE TABLE permissions(user TEXT PRIMARY KEY,active INTEGER); INSERT INTO permissions VALUES('owner',1),('helper',1),('friend',1); COMMIT;",
    );
  const transaction = transactions(db);
  const journal = createDatasetJournal({ db, transaction });
  const supervisor = await createDatasetSupervisor({
    journal,
    directory: privateFolder(join(directory, reopen ? "new-workers" : "workers")),
    maxWorkers,
  });
  const close = async () => {
    if (!db.isOpen) return;
    await supervisor.close();
    db.close();
  };
  cleanups.push(close);
  const host = createDatasetHost<Context>({
    db,
    transaction,
    journal,
    supervisor,
    resolveAuthority(context, request) {
      if (
        request.workspaceId !== "workspace" ||
        db.prepare("SELECT active FROM permissions WHERE user=?").get(context)?.active !== 1
      )
        throw new Error("revoked");
      if (request.access.kind === "app" && request.access.appId !== "form")
        throw new Error("Wrong publication credential.");
      return {
        principalKey: context,
        ...(request.access.kind === "app" ? { appId: "form" } : {}),
        caller:
          context === "owner"
            ? { kind: "owner", userId: "owner" }
            : context === "helper"
              ? {
                  kind: "named",
                  userId: "helper",
                  grantId: "member",
                  access: "view",
                  helper: false,
                }
              : { kind: "link", principalId: "friend", grantId: "public-link" },
      };
    },
    accountCreation(_context, allocation) {
      expect(db.isTransaction).toBe(true);
      expect(allocation.bytes).toBeGreaterThan(0);
    },
    recovery: {
      directory: privateFolder(join(directory, "recovery")),
      limits: { maxTotalBytes: 16 * 1024 * 1024 },
      install: { allowOwnerRecoveryClaim: true },
    },
    ...overrides,
  });
  const activate = () => host.activate("owner", { workspaceId: scope.workspaceId, ...prepared });
  const binding = (operationIds = [id(6)]) => ({
    kind: "dataset" as const,
    datasetId: id(1),
    revision: 1,
    revisionSha256: prepared.revision.revisionSha256,
    operationIds,
  });
  const invoke = (context: Context, operationId: string, input = {}, appId?: string) =>
    host.invoke(context, {
      ...scope,
      revision: prepared.revision.revision,
      revisionSha256: prepared.revision.revisionSha256,
      operationId,
      input,
      idempotencyKey: "request",
      ...(appId ? { access: { kind: "app" as const, appId } } : {}),
    });
  return {
    host,
    db,
    journal,
    supervisor,
    activate,
    invoke,
    binding,
    transaction,
    directory,
    close,
  };
}

it("requires an archived Collection and current owner review of both data and affected apps before permanent deletion", async () => {
  const f = await fixture();
  await f.activate();
  const first = f.host.deletePreview("owner", scope);
  expect(() => f.host.deletePreview("helper", scope)).toThrow(
    "You do not have access to this Collection.",
  );
  const request = {
    ...scope,
    expected: first.cursor,
    reviewToken: first.reviewToken,
    acknowledge: true as const,
  };
  await expect(
    f.host.deleteDataset("owner", { ...request, acknowledge: false as true }),
  ).rejects.toThrow("Review");
  await expect(f.host.deleteDataset("helper", request)).rejects.toThrow(
    "You do not have access to this Collection.",
  );
  f.host.setBinding("owner", { ...scope, appId: "form", binding: f.binding() });
  await expect(f.host.deleteDataset("owner", request)).rejects.toThrow("access changed");
  const next = f.host.deletePreview("owner", { ...scope, limit: 1 });
  expect(next.apps).toMatchObject([{ appId: "form" }]);
  await f.invoke("owner", id(6), { value: "changed" });
  await expect(
    f.host.deleteDataset("owner", {
      ...request,
      expected: next.cursor,
      reviewToken: next.reviewToken,
    }),
  ).rejects.toThrow("The Collection changed. Try again.");
  const live = f.host.deletePreview("owner", scope);
  await expect(
    f.host.deleteDataset("owner", {
      ...request,
      expected: live.cursor,
      reviewToken: live.reviewToken,
    }),
  ).rejects.toThrow("This Collection isn't archived. Archive it before you delete it permanently.");
  expect(f.host.deletionStatus("owner", scope)).toEqual({ deleted: false });
  f.host.archiveDataset("owner", scope);
  expect(f.host.keptDatasetIds("owner", { workspaceId: scope.workspaceId })).toEqual([
    scope.datasetId,
  ]);
  expect(() => f.host.keptDatasetIds("helper", { workspaceId: scope.workspaceId })).toThrow(
    "You do not have access to this Collection.",
  );
  const current = f.host.deletePreview("owner", scope);
  await expect(
    f.host.deleteDataset("owner", {
      ...request,
      expected: current.cursor,
      reviewToken: current.reviewToken,
    }),
  ).resolves.toEqual({ deleted: true, datasetId: scope.datasetId });
  expect(
    f.host.list("owner", { workspaceId: scope.workspaceId, includeArchived: true }).datasets,
  ).toEqual([]);
  expect(f.host.keptDatasetIds("owner", { workspaceId: scope.workspaceId })).toEqual([]);
  for (const table of [
    "dohc_dataset_catalog",
    "dohc_dataset_bindings",
    "dohc_dataset_events",
    "dohc_dataset_receipts",
    "dohc_dataset_checkpoints",
    "dohc_dataset_attempts",
    "dohc_dataset_lifecycle",
  ])
    expect(f.db.prepare(`SELECT count(*) n FROM ${table}`).get()!.n).toBe(0);
  expect(f.db.prepare("SELECT count(*) n FROM dohc_dataset_deletions").get()!.n).toBe(1);
  await expect(f.activate()).rejects.toThrow("deleted");
  await expect(f.invoke("owner", id(6), { value: "changed" })).rejects.toThrow();
});

it("rolls permanent deletion and its tombstone back if private-resource cleanup fails", async () => {
  const f = await fixture({
    deleteResources() {
      throw new Error("cleanup failed");
    },
  });
  await f.activate();
  f.host.archiveDataset("owner", scope);
  const preview = f.host.deletePreview("owner", scope);
  await expect(
    f.host.deleteDataset("owner", {
      ...scope,
      expected: preview.cursor,
      reviewToken: preview.reviewToken,
      acknowledge: true,
    }),
  ).rejects.toThrow("cleanup failed");
  expect(f.host.deletePreview("owner", scope).cursor).toEqual(preview.cursor);
  expect(f.db.prepare("SELECT count(*) n FROM dohc_dataset_deletions").get()!.n).toBe(0);
});

it("rejects deletion at a fenced former authority", async () => {
  const f = await fixture();
  await f.activate();
  const preview = f.host.deletePreview("owner", scope);
  f.journal.fence({ expected: preview.cursor, authorize() {} });
  expect(() => f.host.deletePreview("owner", scope)).toThrow("current host");
  await expect(
    f.host.deleteDataset("owner", {
      ...scope,
      expected: preview.cursor,
      reviewToken: preview.reviewToken,
      acknowledge: true,
    }),
  ).rejects.toThrow("stopped accepting changes to this Collection");
});

it("pages owner-only saved-operation metadata without receipts, payloads, or private results", async () => {
  const f = await fixture();
  await f.activate();
  for (const key of ["secret-retry-1", "secret-retry-2", "secret-retry-3"])
    await f.host.invoke("owner", {
      ...scope,
      revision: 1,
      revisionSha256: prepared.revision.revisionSha256,
      operationId: id(6),
      input: { value: "private payload" },
      idempotencyKey: key,
    });
  const first = f.host.history("owner", { ...scope, limit: 2 });
  expect(first.entries.map((entry) => entry.revision)).toEqual([3, 2]);
  expect(first.nextBeforeRevision).toBe(2);
  expect(first.entries[0]).toMatchObject({
    operation: "create",
    attachmentCount: 0,
    approvedRevisionHash: prepared.revision.revisionSha256,
  });
  expect(first.entries[0]!.callerReference).toMatch(/^[a-f0-9]{64}$/);
  expect(JSON.stringify(first)).not.toMatch(
    /secret-retry|private payload|resultJson|payloadSha256|idempotencyKey|proposalId/,
  );
  const second = f.host.history("owner", {
    ...scope,
    beforeRevision: first.nextBeforeRevision!,
    limit: 2,
  });
  expect(second.entries.map((entry) => entry.revision)).toEqual([1]);
  expect(second.nextBeforeRevision).toBeNull();
  for (const caller of ["helper", "friend"] as const)
    expect(() => f.host.history(caller, scope)).toThrow(
      "You do not have access to this Collection.",
    );
  expect(() => f.host.history("owner", { ...scope, limit: 101 })).toThrow("Invalid");
  expect(() => f.host.history("owner", { ...scope, datasetId: id(99) })).toThrow(
    "You do not have access to this Collection.",
  );
});
it.each([
  ["binary text", "id TEXT PRIMARY KEY NOT NULL", ""],
  ["unproven key with NOCASE", "id TEXT PRIMARY KEY NOT NULL COLLATE NOCASE", ""],
  ["unproven key with RTRIM", "id TEXT PRIMARY KEY NOT NULL COLLATE RTRIM", ""],
  [
    "unproven key with different column and index collations",
    "id TEXT NOT NULL COLLATE NOCASE",
    ", PRIMARY KEY(id COLLATE BINARY)",
  ],
  ["unproven key on another column", "id TEXT NOT NULL UNIQUE", ", PRIMARY KEY(secret)"],
])(
  "recovers an explicitly reversible edit from durable history with %s",
  async (scenario, key, constraint) => {
    const f = await fixture(undefined, 1);
    const reversible = structuredClone(definition);
    reversible.operations.find((operation) => operation.kind === "edit")!.reversible = true;
    reversible.operations.push({
      ...reversible.operations[0]!,
      operationId: id(10),
      name: "annotate",
      kind: "action",
      access: "owner",
      fieldIds: [],
    });
    const sql = `CREATE TABLE items(${key},value TEXT NOT NULL,secret TEXT NOT NULL,version INTEGER NOT NULL${constraint});`;
    // A different physical key must fail even when its value looks exactly like the record id.
    const secret = constraint === ", PRIMARY KEY(secret)" ? "record" : "private";
    const source = `globalThis.operations={
    create(ctx,input){ctx.db.execute('INSERT INTO items VALUES(?,?,?,1)',['record',input.value,'${secret}']);return {id:'record',version:1};},
    annotate(ctx){ctx.db.execute("UPDATE items SET secret='note' WHERE id='record'");return {};},
    edit(ctx,input){const row=ctx.db.query('SELECT value,version FROM items WHERE id=?',[input.id])[0];
      if(!row||row.version!==input.expectedVersion)ctx.refuse('conflict','The record changed.');
      ctx.db.execute('UPDATE items SET value=?,version=version+1 WHERE id=?',[input.values['${id(4)}'],input.id]);
      return {id:input.id,version:row.version+1,priorValues:{'${id(4)}':row.value}};}
  };`;
    const revision = describeDatasetRevision({
      definition: reversible,
      revision: 1,
      schemaSql: sql,
      operationSource: source,
    });
    await f.host.activate("owner", {
      workspaceId: scope.workspaceId,
      revision,
      schemaSql: sql,
      operationSource: source,
    });
    const call = (
      operationId: string,
      input: import("./protocol.js").JsonValue,
      idempotencyKey: string,
    ) =>
      f.host.invoke("owner", {
        ...scope,
        revision: 1,
        revisionSha256: revision.revisionSha256,
        operationId,
        input,
        idempotencyKey,
      });
    await call(id(6), { value: "Alice" }, "create");
    await call(id(8), { id: "record", expectedVersion: 1, values: { [id(4)]: "Alicia" } }, "edit");
    const reopened = createDatasetHost({
      db: f.db,
      transaction: f.transaction,
      journal: f.journal,
      supervisor: f.supervisor,
      resolveAuthority() {
        return { principalKey: "owner", caller: { kind: "owner", userId: "owner" } };
      },
      accountCreation() {},
    });
    const history = reopened.history("owner", scope);
    expect(history.entries[1]!.undo).toBeUndefined();
    const undo = history.entries[0]!.undo!;
    expect(undo).toMatchObject({
      recordId: "record",
      expectedVersion: 2,
      fields: [{ fieldId: id(4), name: "Value", value: "Alice" }],
    });
    expect(JSON.stringify(undo)).not.toContain("private");
    const input = {
      id: undo.recordId,
      expectedVersion: undo.expectedVersion,
      values: Object.fromEntries(undo.fields.map((field) => [field.fieldId, field.value])),
    };
    const digest = f.journal.cursorAt({ scope, revision: 2, authorize() {} })!.digest;
    const reverse = () =>
      reopened.invoke("owner", {
        ...scope,
        revision: 1,
        revisionSha256: revision.revisionSha256,
        operationId: undo.operationId,
        input,
        idempotencyKey: "undo",
        historyUndo: { revision: 2, digest },
      });
    if (scenario !== "binary text") {
      expect(undo).not.toHaveProperty("eventDigest");
      await expect(reverse()).rejects.toMatchObject({ refusal: { code: "stale_record" } });
      return;
    }
    expect(undo).toHaveProperty("eventDigest", digest);
    await reverse();
    await expect(call(undo.operationId, input, "stale-undo")).rejects.toMatchObject({
      refusal: { code: "conflict" },
    });
    // The operation uses its own version convention. Without a known version
    // column, even a change to another field on this record must block Undo.
    expect(reopened.history("owner", scope).entries[0]!.undo).toHaveProperty("eventDigest");
    await call(id(10), {}, "annotate");
    expect(reopened.history("owner", scope).entries[1]!.undo).not.toHaveProperty("eventDigest");
  },
);

async function historyFixture(
  rules: DatasetDefinition,
  schemaSql: string,
  operationSource: string,
) {
  const f = await fixture({ compileOperations: compileDatasetOperations }, 1);
  const revision = describeDatasetRevision({
    definition: rules,
    revision: 1,
    schemaSql,
    operationSource,
  });
  const key = { ...scope, datasetId: rules.datasetId };
  await f.host.activate("owner", {
    workspaceId: key.workspaceId,
    revision,
    schemaSql,
    operationSource,
  });
  const operation = (name: string) => rules.operations.find((op) => op.name === name)!;
  const invoke = (
    name: string,
    input: JsonValue,
    historyUndo?: { revision: number; digest: string },
    retry?: { idempotencyKey: string; undoOf?: string },
  ) =>
    f.host.invoke("owner", {
      ...key,
      revision: 1,
      revisionSha256: revision.revisionSha256,
      operationId: operation(name).operationId,
      input,
      idempotencyKey: crypto.randomUUID(),
      ...retry,
      historyUndo,
    });
  const edit = (name: string, recordId: string | number, value: string) =>
    invoke(name, {
      id: recordId,
      expectedVersion: 1,
      values: { [operation(name).fieldIds[0]!]: value },
    });
  const proof = (revision: number) => ({
    revision,
    digest: f.journal.cursorAt({ scope: key, revision, authorize() {} })!.digest,
  });
  const history = (revision: number) =>
    f.host.history("owner", key).entries.find((entry) => entry.revision === revision)!.undo;
  async function undo(revision: number, name: string, recordId: string | number, previous: string) {
    const fieldId = operation(name).fieldIds[0]!;
    const saved = proof(revision);
    // Exercise the host with the actual journal cursor even if History lost the proof.
    expect.soft(history(revision)).toMatchObject({
      recordId,
      expectedVersion: 2,
      eventDigest: saved.digest,
      fields: [{ fieldId, value: previous }],
    });
    return invoke(
      name,
      { id: recordId, expectedVersion: 2, values: { [fieldId]: previous } },
      saved,
    );
  }
  const rows = async (sql: string) => (await f.host.querySql("owner", { ...key, sql })).rows;
  return { operation, invoke, edit, history, proof, undo, rows, journal: f.journal, key };
}

async function exampleHistory(folder: string, operations = "operations.js") {
  const file = (name: string) =>
    readFile(new URL(`../../../examples/${folder}/${name}`, import.meta.url), "utf8");
  const rules = parseDatasetDefinition(JSON.parse(await file("dataset.json")), {
    descriptorPath: `${folder}/dataset.json`,
  });
  const schemaSql = await file("schema.sql");
  const operationSource = await file(operations);
  return historyFixture(
    rules,
    schemaSql,
    operationSourceToApprove({ definition: rules, schemaSql, operationSource }, null),
  );
}

it("undoes the shipped Workshop Island wrapped rewrite on an integer primary key", async () => {
  const island = await exampleHistory("workshop-island");
  const word = island.operation("rewrite").fieldIds[0]!;
  await island.invoke(
    "rewrite",
    { id: 2, expectedVersion: 1, values: { [word]: "timber" } },
    undefined,
    { idempotencyKey: "rewrite" },
  );
  await expect(
    island.invoke(
      "rewrite",
      { id: "2", expectedVersion: 2, values: { [word]: "plank" } },
      undefined,
      { idempotencyKey: "wrong-key-type", undoOf: "rewrite" },
    ),
  ).rejects.toMatchObject({ refusal: { code: "stale_record" } });
  const restored = await island.undo(1, "rewrite", 2, "plank");
  expect(restored.result).toMatchObject({ id: 2, version: 3, priorValues: { [word]: "timber" } });
});

it("undoes the Workshop Island compass after the map and embers separately turn to ash", async () => {
  const island = await exampleHistory("workshop-island");
  await island.edit("rewrite", 7, "ash");
  expect(island.history(1)).toHaveProperty("eventDigest", island.proof(1).digest);
  await island.edit("rewrite", 8, "ash");
  await island.edit("rewrite", 9, "ash");
  const things =
    "SELECT line,word,_record_version FROM things WHERE line BETWEEN 7 AND 9 ORDER BY line";
  expect(await island.rows(things)).toEqual([
    [7, "ash", 2],
    [8, "ash", 2],
    [9, "ash", 2],
  ]);
  await island.undo(1, "rewrite", 7, "compass");
  expect(await island.rows(things)).toEqual([
    [7, "compass", 3],
    [8, "ash", 2],
    [9, "ash", 2],
  ]);
});

it("undoes a Workshop Island word without moving the thing back to the shelf", async () => {
  const island = await exampleHistory("workshop-island");
  await island.edit("rewrite", 7, "ash");
  expect(island.history(1)).toHaveProperty("eventDigest", island.proof(1).digest);
  await island.invoke("move", { line: 7, version: 2, from: "shelf", to: "pack" });
  const compass = "SELECT word,place,_record_version FROM things WHERE line=7";
  expect(await island.rows(compass)).toEqual([["ash", "pack", 2]]);
  const [move] = island.journal.exportPage({
    scope: island.key,
    through: island.journal.head(island.key, () => {}).cursor,
    afterRevision: 1,
    authorize() {},
  });
  if (move?.kind !== "event") throw Error("Missing move.");
  expect(updateOnlyProposal(move.proposalId)).toBe(true);
  expect(parseRecoveryJournalRecord(JSON.parse(JSON.stringify(move)))).toEqual(move);
  const legacy = move.proposalId.slice(3);
  expect(() => parseRecoveryJournalRecord({ ...move, proposalId: legacy })).toThrow(
    "digest differs",
  );

  await island.undo(1, "rewrite", 7, "compass");
  expect(await island.rows(compass)).toEqual([["compass", "pack", 3]]);

  // An older worker's plain ID cannot rule out a hidden replacement during
  // this edit, either of its own row or of the compass.
  const commit = island.journal.commitOperation;
  vi.spyOn(island.journal, "commitOperation").mockImplementationOnce((input) =>
    commit({ ...input, proposalId: crypto.randomUUID() }),
  );
  await island.edit("rewrite", 8, "ash");
  expect(island.history(4)).not.toHaveProperty("eventDigest");
  expect(island.history(3)).not.toHaveProperty("eventDigest");
  await expect(
    island.invoke(
      "rewrite",
      {
        id: 7,
        expectedVersion: 3,
        values: { [island.operation("rewrite").fieldIds[0]!]: "ash" },
      },
      island.proof(3),
    ),
  ).rejects.toMatchObject({ refusal: { code: "stale_record" } });
});

it("undoes Family Supper setGuest on a table that checks the trimmed guest name", async () => {
  const supper = await exampleHistory("family-supper/list");
  await supper.edit("setGuest", 1, "Kai");
  const seat = "SELECT guest,_record_version FROM places WHERE seat=1";
  expect(await supper.rows(seat)).toEqual([["Kai", 2]]);
  await supper.undo(1, "setGuest", 1, "Bea");
  expect(await supper.rows(seat)).toEqual([["Bea", 3]]);
});

it.each([
  { scenario: "after a generated create on another row", recordId: "B19" },
  { scenario: "on a generated REAL primary key", recordId: 19 },
])("undoes a custom reversible edit $scenario", async ({ recordId }) => {
  const orders = structuredClone(definition);
  if (typeof recordId === "number") orders.tables[0]!.fields[0]!.type = "number";
  orders.operations[0]!.fieldIds = [id(3), id(4), id(5)];
  orders.operations[0]!.access = "owner";
  orders.operations[2]!.reversible = true;
  const schemaSql = generateDatasetSchema(orders);
  const operationSource = completeDatasetOperations({
    definition: orders,
    schemaSql,
    operationSource: `globalThis.operations={edit(ctx,input){
      const row=ctx.db.query('SELECT value,_record_version FROM items WHERE id=?',[input.id])[0];
      if(!row || row._record_version!==input.expectedVersion)ctx.refuse('stale_record','The record changed.');
      ctx.db.execute('UPDATE items SET value=?,_record_version=_record_version+1 WHERE id=?',[input.values['${id(4)}'],input.id]);
      return {id:input.id,version:row._record_version+1,priorValues:{'${id(4)}':row.value}};
    }};`,
  });
  const list = await historyFixture(orders, schemaSql, operationSource);
  const create = (key: string | number, value: string) =>
    list.invoke("create", { values: { [id(3)]: key, [id(4)]: value, [id(5)]: "private" } });
  await create(recordId, "Monday");
  await list.edit("edit", recordId, "Tuesday");
  if (typeof recordId === "string") {
    expect(list.history(2)).toHaveProperty("eventDigest", list.proof(2).digest);
    await create("C20", "Friday");
  } else {
    expect(await list.rows("SELECT typeof(id) FROM items")).toEqual([["real"]]);
  }
  await list.undo(2, "edit", recordId, "Monday");
  expect(await list.rows("SELECT id,value,_record_version FROM items ORDER BY id")).toEqual([
    [recordId, "Monday", 3],
    ...(typeof recordId === "string" ? [["C20", "Friday", 1]] : []),
  ]);
});

it.each(["History", "grid"])("undoes a Stock orders status change via %s", async (surface) => {
  const orders = await exampleHistory("stock-orders", "backend.ts");
  const order = await orders.invoke("placeOrder", {
    customerName: "Jo",
    items: [{ itemId: "shirt-m", quantity: 1 }],
  });
  const { id } = order.result as { id: string };
  const field = orders.operation("editOrderStatus").fieldIds[0]!;
  const status = (expectedVersion: number, value: string) => ({
    id,
    expectedVersion,
    values: { [field]: value },
  });
  const read = "SELECT status,version FROM orders";
  await orders.invoke("editOrderStatus", status(1, "confirmed"), undefined, {
    idempotencyKey: "confirm",
  });
  expect(await orders.rows(read)).toEqual([["confirmed", 2]]);
  if (surface === "History") await orders.undo(2, "editOrderStatus", id, "pending");
  else
    await orders.invoke("editOrderStatus", status(2, "pending"), undefined, {
      idempotencyKey: "reverse",
      undoOf: "confirm",
    });
  expect(await orders.rows(read)).toEqual([["pending", 3]]);
  expect(await orders.rows("SELECT quantity FROM order_items")).toEqual([[1]]);
});

it("restores a Reading list edit containing an unchanged title", async () => {
  const books = await exampleHistory("my-corner/books");
  const [title, page] = books.operation("editBook").fieldIds;
  const edit = (expectedVersion: number, value: number) => ({
    id: "03",
    expectedVersion,
    values: { [title!]: "Blue Hour Ferry", [page!]: value },
  });
  const current = "SELECT title,page,_record_version FROM books WHERE id='03'";
  await books.invoke("editBook", edit(1, 96));
  expect(await books.rows(current)).toEqual([["Blue Hour Ferry", 96, 2]]);
  expect.soft(books.history(1)).toHaveProperty("eventDigest", books.proof(1).digest);
  await books.invoke("editBook", edit(2, 84), books.proof(1));
  expect(await books.rows(current)).toEqual([["Blue Hour Ferry", 84, 3]]);
});

it("refuses to undo an edit that replaced its own record", async () => {
  const orders = structuredClone(definition);
  orders.operations[0]!.fieldIds = [id(3), id(4), id(5)];
  orders.operations[0]!.access = "owner";
  orders.operations[2]!.reversible = true;
  const schemaSql = generateDatasetSchema(orders);
  const operationSource = completeDatasetOperations({
    definition: orders,
    schemaSql,
    operationSource: `globalThis.operations={edit(ctx,input){
      const row=ctx.db.query('SELECT value,_record_version FROM items WHERE id=?',[input.id])[0];
      if(!row || row._record_version!==input.expectedVersion)ctx.refuse('stale_record','The record changed.');
      ctx.db.execute('DELETE FROM items WHERE id=?',[input.id]);
      ctx.db.execute('INSERT INTO items(id,value,secret,_record_version) VALUES(?,?,?,?)',[input.id,input.values['${id(4)}'],'Tray',row._record_version+1]);
      return {id:input.id,version:row._record_version+1,priorValues:{'${id(4)}':row.value}};
    }};`,
  });
  const list = await historyFixture(orders, schemaSql, operationSource);
  await list.invoke("create", { values: { [id(3)]: "B19", [id(4)]: "Monday", [id(5)]: "Mug" } });
  const edit = (expectedVersion: number, value: string) => ({
    id: "B19",
    expectedVersion,
    values: { [id(4)]: value },
  });
  await list.invoke("edit", edit(1, "Tuesday"), undefined, { idempotencyKey: "first" });
  expect.soft(list.history(2)).not.toHaveProperty("eventDigest");
  const undo = edit(2, "Monday");
  const stale = { refusal: { code: "stale_record" } };
  await expect.soft(list.invoke("edit", undo, list.proof(2))).rejects.toMatchObject(stale);
  await expect
    .soft(list.invoke("edit", undo, undefined, { idempotencyKey: "grid", undoOf: "first" }))
    .rejects.toMatchObject(stale);
  expect(await list.rows("SELECT value,secret,_record_version FROM items")).toEqual([
    ["Tuesday", "Tray", 2],
  ]);
});

const replaceB19 = [
  "DELETE FROM items WHERE id='B19'",
  "INSERT INTO items (id,value,secret,_record_version) VALUES ('B19','Mon PM','Mug',2)",
];
const updateC20 = "UPDATE items SET secret='Cup' WHERE id='C20'";
it.each([
  {
    scenario: "an authored replacement even when SQLite records no difference",
    statements: replaceB19,
    updatesOnly: false,
    changed: [],
  },
  {
    scenario: "an identical replacement hidden behind an unrelated update",
    statements: [...replaceB19, updateC20],
    updatesOnly: false,
    changed: ["C20"],
  },
  {
    scenario: "a version-only update",
    statements: ["UPDATE items SET _record_version=_record_version+1 WHERE id='B19'"],
    updatesOnly: true,
    changed: ["B19"],
  },
  {
    scenario: "an indirect change to the edited field at the same version",
    trigger: `CREATE TRIGGER edit_value AFTER UPDATE OF secret ON items
              BEGIN UPDATE items SET value='Tue AM' WHERE id='B19'; END;`,
    statements: [updateC20],
    updatesOnly: true,
    changed: ["B19", "C20"],
  },
])(
  "blocks History Undo across $scenario",
  async ({ statements, trigger, updatesOnly, changed }) => {
    const orders = structuredClone(definition);
    orders.operations[0]!.fieldIds = [id(3), id(4), id(5)];
    orders.operations[0]!.access = "owner";
    orders.operations[2]!.reversible = true;
    orders.operations.push({
      ...orders.operations[0]!,
      operationId: id(10),
      name: "change",
      kind: "action",
      fieldIds: [],
    });
    const schemaSql = generateDatasetSchema(orders) + (trigger ?? "");
    const operationSource = completeDatasetOperations({
      definition: orders,
      schemaSql,
      operationSource: `globalThis.operations={change(ctx){
      for (const sql of ${JSON.stringify(statements)}) ctx.db.execute(sql,[]);
      return {};
    }};`,
    });
    const list = await historyFixture(orders, schemaSql, operationSource);
    const create = (key: string) =>
      list.invoke("create", { values: { [id(3)]: key, [id(4)]: "Mon AM", [id(5)]: "Mug" } });
    await create("B19");
    if (statements.includes(updateC20)) await create("C20");
    await list.edit("edit", "B19", "Mon PM");
    const after = list.journal.head(list.key, () => {}).cursor;
    const proof = list.proof(after.revision);
    expect(list.history(after.revision)).toHaveProperty("eventDigest", proof.digest);
    await list.invoke("change", {});
    const event = list.journal.events({ scope: list.key, after, authorize() {} }).events[0]!;
    expect(updateOnlyProposal(event.proposalId)).toBe(updatesOnly);
    if (!changed.length) expect(event.changeset.byteLength).toBe(0);
    const rows = [...decodeChangeset(event.changeset)];
    expect(rows.map((row) => row.old[0]).sort()).toEqual(changed);
    if (trigger) expect(rows.find((row) => row.old[0] === "B19")?.indirect).toBe(true);
    expect(list.history(after.revision)).not.toHaveProperty("eventDigest");
    await expect(
      list.invoke("edit", { id: "B19", expectedVersion: 2, values: { [id(4)]: "Mon AM" } }, proof),
    ).rejects.toMatchObject({ refusal: { code: "stale_record" } });
  },
);

async function reversibleOrders(
  overrides?: Partial<DatasetHostOptions<Context>>,
  firstValue = "Mon AM",
) {
  const f = await fixture(overrides, 1);
  const orders = structuredClone(definition);
  orders.operations[0]!.fieldIds = [id(3), id(4), id(5)];
  orders.operations[0]!.access = "owner";
  orders.operations[2]!.reversible = true;
  orders.operations[2]!.fieldIds = [id(4), id(5)];
  orders.operations.push({
    operationId: id(10),
    name: "remove",
    label: "Remove",
    tableId: id(2),
    kind: "delete",
    access: "owner",
    readOnly: false,
    fieldIds: [],
  });
  const schemaSql = generateDatasetSchema(orders);
  const operationSource = generateDatasetOperations(orders);
  const revision = describeDatasetRevision({
    definition: orders,
    revision: 1,
    schemaSql,
    operationSource,
  });
  await f.host.activate("owner", {
    workspaceId: scope.workspaceId,
    revision,
    schemaSql,
    operationSource,
  });
  const request = { ...scope, revision: 1, revisionSha256: revision.revisionSha256 };
  const create = (slot: string, value: string, title: string) =>
    f.host.invoke("owner", {
      ...request,
      operationId: id(6),
      idempotencyKey: title,
      input: { values: { [id(3)]: slot, [id(4)]: value, [id(5)]: title } },
    });
  const edit = (value: string, expectedVersion: number, idempotencyKey: string) => ({
    ...request,
    operationId: id(8),
    idempotencyKey,
    input: { id: "B19", expectedVersion, values: { [id(4)]: value } },
  });
  const proof = (revision: number) => ({
    revision,
    digest: f.journal.cursorAt({ scope, revision, authorize() {} })!.digest,
  });
  const read = (host = f.host) =>
    host.invoke("owner", {
      ...request,
      operationId: id(9),
      idempotencyKey: "read",
      input: { limit: 50 },
      includeSnapshot: true,
    });
  await create("B19", firstValue, "Blue mug");
  return { f, request, create, edit, proof, read };
}

it("keeps a replacement intact on reopen when grid Undo targets an earlier record with the same key, version and value", async () => {
  const { f, request, create, edit, read } = await reversibleOrders();
  const original = edit("Mon PM", 1, id(11));
  expect(await f.host.invoke("owner", original)).toMatchObject({
    revision: 2,
    result: { id: "B19", version: 2, priorValues: { [id(4)]: "Mon AM" } },
  });
  await f.host.invoke("owner", {
    ...request,
    operationId: id(10),
    idempotencyKey: id(12),
    input: { id: "B19", expectedVersion: 2 },
  });
  await create("B19", "Thu AM", "Oak tray");
  await f.host.invoke("owner", edit("Mon PM", 1, id(13)));
  const cursor = f.journal.head(scope, () => {}).cursor;
  expect(cursor.revision).toBe(5);
  const change = edit("Mon AM", 2, id(14));
  const reversal = { ...change, undoOf: original.idempotencyKey };
  const answer = await f.host.invoke("owner", reversal).catch((error: unknown) => error);
  await f.close();
  const reopened = await fixture(undefined, 1, f.directory);
  expect(await read(reopened.host)).toMatchObject({
    revision: 5,
    snapshotDigest: cursor.digest,
    result: {
      rows: [{ id: "B19", version: 2, values: { [id(4)]: "Mon PM", [id(5)]: "Oak tray" } }],
    },
  });
  expect(answer).toMatchObject({ refusal: { code: "stale_record" } });
  // Someone intentionally setting the same value on the replacement can still do so.
  expect(await reopened.host.invoke("owner", change)).toMatchObject({
    revision: 6,
    result: { version: 3 },
  });
});

it("lets a named editor undo a long edit past an unrelated write and recover the saved answer on retry", async () => {
  const previous = "長".repeat(8_000);
  const { f, request, create, edit, proof, read } = await reversibleOrders(undefined, previous);
  f.host.setDataGrant("owner", {
    ...scope,
    principalKey: "helper",
    grant: {
      revision: 1,
      revisionSha256: request.revisionSha256,
      operationIds: [id(8)],
      discover: true,
    },
  });
  const original = edit("Mon PM", 1, id(11));
  await f.host.invoke("helper", original);
  expect(f.host.history("owner", scope).entries[0]!.undo).toBeUndefined();
  await create("C20", "Wed PM", "Teapot");
  const undo = { ...edit(previous, 2, id(12)), undoOf: original.idempotencyKey };
  const stale = { refusal: { code: "stale_record" } };
  await expect(f.host.invoke("owner", undo)).rejects.toMatchObject(stale);
  await expect(
    f.host.invoke("helper", { ...edit(previous, 2, id(12)), historyUndo: proof(2) }),
  ).rejects.toMatchObject({ code: "not_authorized" });
  await expect(
    f.host.invoke("helper", { ...undo, input: { ...undo.input, values: { [id(4)]: "short" } } }),
  ).rejects.toMatchObject(stale);
  // A complete page of events still has to describe the worker's actual snapshot.
  const page = f.journal.events({
    scope,
    after: f.journal.cursorAt({ scope, revision: 1, authorize() {} })!,
    authorize() {},
  });
  vi.spyOn(f.journal, "events").mockReturnValueOnce({
    ...page,
    head: { ...page.head, digest: proof(2).digest },
  });
  await expect(f.host.invoke("helper", undo)).rejects.toMatchObject(stale);
  const saved = await f.host.invoke("helper", undo);
  expect(saved).toMatchObject({ revision: 4, replayed: false, result: { id: "B19", version: 3 } });
  await f.close();
  const reopened = await fixture(undefined, 1, f.directory);
  expect(await read(reopened.host)).toMatchObject({
    revision: 4,
    result: {
      rows: [
        { id: "B19", version: 3, values: { [id(4)]: previous, [id(5)]: "Blue mug" } },
        { id: "C20", version: 1, values: { [id(4)]: "Wed PM", [id(5)]: "Teapot" } },
      ],
    },
  });
  expect(await reopened.host.invoke("helper", undo)).toMatchObject({
    revision: 4,
    replayed: true,
    result: saved.result,
  });
  for (const undoOf of [undefined, id(13)])
    await expect(reopened.host.invoke("helper", { ...undo, undoOf })).rejects.toThrow(/retry key/);
  reopened.host.setDataGrant("owner", { ...scope, principalKey: "helper", grant: null });
  await expect(reopened.host.invoke("helper", undo)).rejects.toMatchObject({
    code: "not_authorized",
  });
});

it("keeps grid Undo exclusive to one person's exact edit even when their agent shares the owner key", async () => {
  let agent = false;
  const { f, edit, proof, create } = await reversibleOrders({
    resolveAuthority: () => ({
      principalKey: "owner",
      caller: { kind: "owner", userId: "owner" },
      ...(agent ? { agent: { depth: 0 } } : {}),
    }),
  });
  const original = edit("Mon PM", 1, id(11));
  const undo = { ...edit("Mon AM", 2, id(12)), undoOf: original.idempotencyKey };
  await f.host.invoke("owner", original);
  for (const invalid of [
    { ...undo, undoOf: "" },
    { ...undo, undoOf: "é".repeat(65) },
    { ...undo, undoOf: undo.idempotencyKey },
    { ...undo, historyUndo: proof(2) },
    { ...undo, approved: true as const },
  ])
    await expect(f.host.invoke("owner", invalid)).rejects.toMatchObject({ code: "invalid" });
  const stale = { refusal: { code: "stale_record" } };
  for (const input of [
    { ...undo.input, id: "C20" },
    { ...undo.input, expectedVersion: 1 },
    { ...undo.input, values: { ...undo.input.values, [id(5)]: "Another mug" } },
  ])
    await expect(f.host.invoke("owner", { ...undo, input })).rejects.toMatchObject(stale);
  agent = true;
  await expect(f.host.invoke("owner", undo)).rejects.toMatchObject({ code: "not_authorized" });
  agent = false;
  await create("C20", "Wed PM", "Teapot");
  expect(await f.host.invoke("owner", undo)).toMatchObject({ revision: 4, result: { version: 3 } });
  await expect(
    f.host.invoke("owner", { ...edit("Mon AM", 2, id(12)), historyUndo: proof(2) }),
  ).rejects.toThrow(/retry key/);
  agent = true;
  await f.host.invoke("owner", edit("Thu PM", 3, id(13)));
  agent = false;
  await expect(
    f.host.invoke("owner", { ...edit("Mon AM", 4, id(14)), undoOf: id(13) }),
  ).rejects.toMatchObject(stale);
});

it("ties History Undo to the original edit even when a replacement reuses its key, version and value", async () => {
  const { f, request, create, edit, proof, read } = await reversibleOrders();
  await f.host.invoke("owner", edit("Mon PM", 1, "original"));
  const undo = { ...edit("Mon AM", 2, "undo"), historyUndo: proof(2) };
  await f.host.invoke("owner", {
    ...request,
    operationId: id(10),
    idempotencyKey: "remove",
    input: { id: "B19", expectedVersion: 2 },
  });
  await create("B19", "Thu AM", "Oak tray");
  await f.host.invoke("owner", edit("Mon PM", 1, "replacement"));
  const stale = { refusal: { code: "stale_record" } };
  await expect(f.host.invoke("owner", undo)).rejects.toMatchObject(stale);
  const scan = vi.spyOn(f.journal, "events");
  const history = f.host.history("owner", scope);
  expect(scan).toHaveBeenCalledTimes(1);
  expect(history).toMatchObject({ headRevision: 5, snapshotDigest: (await read()).snapshotDigest });
  expect(history.entries[0]!.undo).toMatchObject({ eventDigest: proof(5).digest });
  expect(history.entries[3]!.undo).toMatchObject({ fields: [{ value: "Mon AM" }] });
  expect(history.entries[3]!.undo).not.toHaveProperty("eventDigest");
  const fresh = { ...edit("Thu AM", 2, "fresh"), historyUndo: proof(5) };
  for (const changed of [
    { ...fresh, historyUndo: { ...proof(5), digest: proof(2).digest } },
    { ...fresh, input: undo.input },
    { ...fresh, input: { ...fresh.input, id: "C20" } },
    { ...fresh, input: { ...fresh.input, expectedVersion: 1 } },
    { ...fresh, operationId: id(10) },
  ])
    await expect(f.host.invoke("owner", changed)).rejects.toMatchObject(stale);
  await create("C20", "Wed PM", "Teapot");
  // The original event alone does not prove continuity through the current head.
  const incomplete = f.journal.events({
    scope,
    after: f.journal.cursorAt({ scope, revision: 4, authorize() {} })!,
    limit: 1,
    authorize() {},
  });
  scan.mockReturnValueOnce(incomplete);
  await expect(f.host.invoke("owner", fresh)).rejects.toMatchObject(stale);
  vi.spyOn(f.journal, "cursorAt").mockReturnValueOnce(null);
  await expect(f.host.invoke("owner", fresh)).rejects.toMatchObject(stale);
  expect(await f.host.invoke("owner", fresh)).toMatchObject({ revision: 7, replayed: false });
  const redo = { ...edit("Mon PM", 3, "redo"), historyUndo: proof(7) };
  expect(await f.host.invoke("owner", redo)).toMatchObject({ revision: 8, replayed: false });
  expect(await f.host.invoke("owner", fresh)).toMatchObject({ revision: 7, replayed: true });
  await expect(f.host.invoke("owner", { ...fresh, historyUndo: proof(2) })).rejects.toThrow(
    /retry key/,
  );
  await expect(f.host.invoke("owner", { ...fresh, historyUndo: undefined })).rejects.toThrow(
    /retry key/,
  );
  expect(await read()).toMatchObject({
    result: {
      rows: [
        { id: "B19", version: 4, values: { [id(4)]: "Mon PM", [id(5)]: "Oak tray" } },
        { id: "C20", version: 1, values: { [id(4)]: "Wed PM" } },
      ],
    },
  });
});

it("keeps submission, data discovery, private reads, and source approval separate", async () => {
  const f = await fixture();
  await f.activate();
  f.host.setBinding("owner", { ...scope, appId: "form", binding: f.binding([id(6), id(9)]) });
  await expect(f.invoke("friend", id(9), {}, "form")).rejects.toThrow(
    "You do not have access to this Collection.",
  );
  await expect(f.invoke("friend", id(6), { value: "hello" }, "another-form")).rejects.toThrow(
    "Wrong publication",
  );
  expect(() => f.host.describe("friend", scope)).toThrow(
    "You do not have access to this Collection.",
  );
  expect(f.host.list("friend", { workspaceId: "workspace" })).toEqual({
    datasets: [],
    nextCursor: null,
  });
  expect(() => f.host.approvedArtifacts("helper", scope)).toThrow(
    "You do not have access to this Collection.",
  );
  expect(() =>
    f.host.setBinding("helper", { ...scope, appId: "form", binding: f.binding() }),
  ).toThrow("You do not have access to this Collection.");
  expect(() =>
    f.host.setDataGrant("owner", {
      ...scope,
      principalKey: "helper",
      grant: {
        revision: 1,
        revisionSha256: prepared.revision.revisionSha256,
        operationIds: [id(9)],
        discover: true,
      },
    }),
  ).toThrow(
    expect.objectContaining({ code: "invalid", message: expect.stringContaining("Owner-only") }),
  );
  expect(() =>
    f.host.setBinding("owner", {
      ...scope,
      appId: "form",
      binding: { ...f.binding(), revisionSha256: "0".repeat(64) },
    }),
  ).toThrow();
});

it("blocks queued operations and receipt disclosure after binding or data grant revocation", async () => {
  const f = await fixture();
  await f.activate();
  f.host.setBinding("owner", { ...scope, appId: "form", binding: f.binding() });
  const first = f.invoke("friend", id(6), { value: "first" }, "form");
  f.host.setBinding("owner", { ...scope, appId: "form", binding: null });
  await expect(first).rejects.toThrow("You do not have access to this Collection.");
  expect((await f.invoke("owner", id(7))).result).toEqual([]);
  f.host.setBinding("owner", { ...scope, appId: "form", binding: f.binding() });
  await f.invoke("friend", id(6), { value: "saved" }, "form");
  expect((await f.invoke("friend", id(6), { value: "saved" }, "form")).replayed).toBe(true);
  await expect(f.invoke("friend", id(6), { value: "changed retry" }, "form")).rejects.toThrow();
  f.host.setBinding("owner", { ...scope, appId: "form", binding: null });
  await expect(f.invoke("friend", id(6), { value: "saved" }, "form")).rejects.toThrow(
    "You do not have access to this Collection.",
  );
  f.host.setDataGrant("owner", {
    ...scope,
    principalKey: "helper",
    grant: {
      revision: 1,
      revisionSha256: prepared.revision.revisionSha256,
      operationIds: [id(7)],
      discover: true,
    },
  });
  const read = f.invoke("helper", id(7));
  f.host.setDataGrant("owner", { ...scope, principalKey: "helper", grant: null });
  await expect(read).rejects.toThrow("You do not have access to this Collection.");
});

it("refuses on the next call after warm permissions change their stored rules, binding, grant, or authority", async () => {
  let token = "first",
    rotateBeforeCommit = false;
  const f = await fixture({
    resolveAuthority(context, request) {
      const app = request.access.kind === "app" ? { appId: "form" } : {};
      if (context === "owner")
        return { principalKey: "owner", ...app, caller: { kind: "owner", userId: "owner" } };
      return context === "helper"
        ? {
            principalKey: "helper",
            ...app,
            authorityToken: token,
            caller: {
              kind: "named",
              userId: "helper",
              grantId: "member",
              access: "view",
              helper: false,
            },
          }
        : {
            principalKey: context,
            ...app,
            caller: { kind: "link", principalId: context, grantId: "public-link" },
          };
    },
    operationResources() {
      if (rotateBeforeCommit) token = "rotated";
      return {};
    },
  });
  await f.activate();
  let request = 0;
  const call = (context: Context, operationId: string, input = {}, appId?: string) =>
    f.host.invoke(context, {
      ...scope,
      revision: 1,
      revisionSha256: prepared.revision.revisionSha256,
      operationId,
      input,
      idempotencyKey: `request-${++request}`,
      ...(appId ? { access: { kind: "app" as const, appId } } : {}),
    });
  const grant = (operationIds: string[] | null) =>
    f.host.setDataGrant("owner", {
      ...scope,
      principalKey: "helper",
      grant: operationIds && {
        revision: 1,
        revisionSha256: prepared.revision.revisionSha256,
        operationIds,
        discover: true,
      },
    });
  f.host.setBinding("owner", { ...scope, appId: "form", binding: f.binding([id(6), id(7)]) });
  grant([id(7)]);
  for (let round = 0; round < 3; round++) {
    await call("friend", id(6), { value: `warm ${round}` }, "form");
    await call("helper", id(7), {}, "form");
    await call("helper", id(7));
  }

  const { revision, operation } = f.host.authorize("helper", {
    ...scope,
    ...prepared.revision,
    operationId: id(7),
  });
  expect(() => (revision.definition.operations as unknown[]).push({})).toThrow(TypeError);
  expect(() => Object.assign(revision.definition.operations[0]!, { access: "link" })).toThrow(
    TypeError,
  );
  expect(() => Object.assign(operation, { access: "link" })).toThrow(TypeError);

  rotateBeforeCommit = true;
  await expect(call("helper", id(7))).rejects.toThrow("You do not have access to this Collection.");
  rotateBeforeCommit = false;
  await call("helper", id(7));

  grant(null);
  await expect(call("helper", id(7), {}, "form")).rejects.toThrow(
    "You do not have access to this Collection.",
  );
  await expect(call("helper", id(7))).rejects.toThrow("You do not have access to this Collection.");
  grant([id(7)]);
  await call("helper", id(7), {}, "form");
  grant([id(6)]);
  await expect(call("helper", id(7))).rejects.toThrow("You do not have access to this Collection.");
  await expect(call("helper", id(7), {}, "form")).rejects.toThrow(
    "You do not have access to this Collection.",
  );
  grant([id(7)]);
  await call("helper", id(7));

  f.host.setBinding("owner", { ...scope, appId: "form", binding: f.binding([id(7)]) });
  await expect(call("friend", id(6), { value: "narrowed" }, "form")).rejects.toThrow(
    "You do not have access to this Collection.",
  );
  f.host.setBinding("owner", { ...scope, appId: "form", binding: f.binding([id(6), id(7)]) });
  await call("friend", id(6), { value: "restored" }, "form");

  const stored = JSON.parse(
    String(f.db.prepare("SELECT revision_json FROM dohc_dataset_catalog").get()!.revision_json),
  );
  stored.definition.operations[0].access = "owner";
  f.db.prepare("UPDATE dohc_dataset_catalog SET revision_json=?").run(JSON.stringify(stored));
  await expect(call("friend", id(6), { value: "owner only" }, "form")).rejects.toThrow(
    "You do not have access to this Collection.",
  );
});

it("intersects admin app operations with the explicit data grant and refuses stale views", async () => {
  const f = await fixture();
  await f.activate();
  f.host.setBinding("owner", {
    ...scope,
    appId: "form",
    binding: f.binding([id(6), id(7), id(8)]),
  });
  f.host.setDataGrant("owner", {
    ...scope,
    principalKey: "helper",
    grant: {
      revision: 1,
      revisionSha256: prepared.revision.revisionSha256,
      operationIds: [id(7)],
      discover: false,
    },
  });
  await expect(f.invoke("helper", id(7), {}, "form")).resolves.toMatchObject({ result: [] });
  await expect(f.invoke("helper", id(8), {}, "form")).rejects.toThrow(
    "You do not have access to this Collection.",
  );
  expect(() => f.host.describe("helper", scope)).toThrow(
    "You do not have access to this Collection.",
  );
  await expect(
    f.host.invoke("owner", {
      ...scope,
      revision: 1,
      revisionSha256: "0".repeat(64),
      operationId: id(6),
      input: {},
      idempotencyKey: "request",
    }),
  ).rejects.toThrow("Its owner must approve this access again.");
});

it("exposes complete migration previews only to the current owner and commits the reviewed values", async () => {
  const f = await fixture();
  await f.activate();
  await f.invoke("owner", id(6), { value: "saved" });
  const expected = f.host.approvedArtifacts("owner", scope).cursor;
  const revision = describeDatasetRevision({ definition, revision: 2, schemaSql, operationSource });
  const input = {
    workspaceId: scope.workspaceId,
    revision,
    schemaSql,
    operationSource,
    expected,
    migrationSql: "UPDATE items SET value=lower(hex(randomblob(12)));",
  };
  await expect(f.host.prepareMigration("helper", input)).rejects.toThrow();
  const candidate = await f.host.prepareMigration("owner", input),
    request = { ...scope, candidateId: candidate.candidateId };
  expect(() => f.host.migrationPreviewPage("helper", request)).toThrow();
  expect(f.host.migrationPreviewPage("owner", request)).toEqual(candidate.preview.firstPage);
  expect((await f.invoke("owner", id(7))).result).toMatchObject([{ value: "saved" }]);
  const approval = { ...request, checkpointSha256: candidate.checkpointSha256 };
  const cancelled = AbortSignal.abort(new Error("Cancelled before approval"));
  await expect(f.host.approveMigration("owner", { ...approval, signal: cancelled })).rejects.toBe(
    cancelled.reason,
  );
  expect(f.host.approvedArtifacts("owner", scope).cursor).toEqual(expected);

  const controller = new AbortController();
  const commit = f.journal.transitionCheckpoint.bind(f.journal);
  vi.spyOn(f.journal, "transitionCheckpoint").mockImplementationOnce((input) => {
    const cursor = commit(input);
    controller.abort(new Error("Cancelled after commit"));
    return cursor;
  });
  const result = await f.host.approveMigration("owner", { ...approval, signal: controller.signal });
  expect(controller.signal.aborted).toBe(true);
  expect(result.revision).toEqual(revision);
  const rows = await f.host.invoke("owner", {
    ...scope,
    revision: 2,
    revisionSha256: revision.revisionSha256,
    operationId: id(9),
    input: {},
    idempotencyKey: "after",
  });
  expect(rows.result).toEqual([candidate.preview.firstPage.changes[0]!.after]);
});

it("undoes the latest migration for the Owner only, until a record is saved after it", async () => {
  // One worker, so preparing the undo must stop another Collection's idle worker.
  const f = await fixture(
    {
      resolveGovernor: (context) => ({
        role: context === "owner" ? "owner" : "admin",
        userId: context,
        token: context,
      }),
    },
    1,
  );
  await f.activate();
  const other = describeDatasetRevision({
    definition: { ...definition, datasetId: id(20) },
    revision: 1,
    schemaSql,
    operationSource,
  });
  await f.host.activate("owner", {
    workspaceId: scope.workspaceId,
    revision: other,
    schemaSql,
    operationSource,
  });
  await f.invoke("owner", id(6), { value: "saved" });
  await f.host.invoke("owner", {
    ...scope,
    revision: 1,
    revisionSha256: prepared.revision.revisionSha256,
    operationId: id(6),
    input: { value: "second" },
    idempotencyKey: "second",
  });
  const source2 = operationSource.replace("ORDER BY id", "ORDER BY value");
  const revision2 = describeDatasetRevision({
    definition,
    revision: 2,
    schemaSql,
    operationSource: source2,
  });
  const read = async (revision: { revision: number; revisionSha256: string }, key: string) =>
    (
      await f.host.invoke("owner", {
        ...scope,
        revision: revision.revision,
        revisionSha256: revision.revisionSha256,
        operationId: id(7),
        input: {},
        idempotencyKey: key,
      })
    ).result;
  const migrate = async () => {
    const change = await f.host.prepareMigration("owner", {
      workspaceId: scope.workspaceId,
      revision: revision2,
      schemaSql,
      operationSource: source2,
      expected: f.host.approvedArtifacts("owner", scope).cursor,
      migrationSql: "UPDATE items SET value=upper(value);",
    });
    await f.host.approveMigration("owner", {
      ...scope,
      candidateId: change.candidateId,
      checkpointSha256: change.checkpointSha256,
    });
  };
  await migrate();
  expect(await read(revision2, "migrated")).toMatchObject([
    { value: "SAVED" },
    { value: "SECOND" },
  ]);
  const saved = f.host.historyRevision("owner", {
    ...scope,
    revisionSha256: prepared.revision.revisionSha256,
  });
  const revision3 = describeDatasetRevision({
    ...saved,
    definition: saved.revision.definition,
    revision: 3,
  });
  const undo = () => ({
    workspaceId: scope.workspaceId,
    ...saved,
    revision: revision3,
    expected: f.host.approvedArtifacts("owner", scope).cursor,
    migrationSql: "UPDATE items SET value='ignored';",
    restore: true as const,
  });
  await expect(f.host.prepareMigration("helper", undo())).rejects.toThrow(
    "You do not have access to this Collection.",
  );
  await expect(
    f.host.prepareMigration("owner", {
      ...undo(),
      revision: describeDatasetRevision({
        definition,
        revision: 3,
        schemaSql,
        operationSource: source2,
      }),
      operationSource: source2,
    }),
  ).rejects.toThrow("Undoing a change restores the rules it replaced.");
  await f.host.invoke("owner", {
    workspaceId: scope.workspaceId,
    datasetId: id(20),
    revision: 1,
    revisionSha256: other.revisionSha256,
    operationId: id(7),
    input: {},
    idempotencyKey: "other",
  });
  const candidate = await f.host.prepareMigration("owner", undo());
  expect(candidate.restore).toEqual({ revision: 2 });
  await f.host.approveMigration("owner", {
    ...scope,
    candidateId: candidate.candidateId,
    checkpointSha256: candidate.checkpointSha256,
  });
  expect(await read(revision3, "undone")).toMatchObject([{ value: "saved" }, { value: "second" }]);
  expect(f.host.approvedArtifacts("owner", scope).revision).toEqual(revision3);
});

it("refuses to undo a migration once a record is saved after it or after the undo was prepared", async () => {
  const f = await fixture();
  await f.activate();
  await f.invoke("owner", id(6), { value: "saved" });
  const source2 = operationSource.replace("ORDER BY id", "ORDER BY value");
  const revision2 = describeDatasetRevision({
    definition,
    revision: 2,
    schemaSql,
    operationSource: source2,
  });
  const change = await f.host.prepareMigration("owner", {
    workspaceId: scope.workspaceId,
    revision: revision2,
    schemaSql,
    operationSource: source2,
    expected: f.host.approvedArtifacts("owner", scope).cursor,
    migrationSql: "UPDATE items SET value=upper(value);",
  });
  await f.host.approveMigration("owner", {
    ...scope,
    candidateId: change.candidateId,
    checkpointSha256: change.checkpointSha256,
  });
  const saved = f.host.historyRevision("owner", {
    ...scope,
    revisionSha256: prepared.revision.revisionSha256,
  });
  const undo = () => ({
    workspaceId: scope.workspaceId,
    ...saved,
    revision: describeDatasetRevision({
      ...saved,
      definition: saved.revision.definition,
      revision: 3,
    }),
    expected: f.host.approvedArtifacts("owner", scope).cursor,
    migrationSql: "SELECT 1;",
    restore: true as const,
  });
  const save = (key: string) =>
    f.host.invoke("owner", {
      ...scope,
      revision: 2,
      revisionSha256: revision2.revisionSha256,
      operationId: id(6),
      input: { value: key },
      idempotencyKey: key,
    });
  const candidate = await f.host.prepareMigration("owner", undo());
  await save("during review");
  await expect(
    f.host.approveMigration("owner", {
      ...scope,
      candidateId: candidate.candidateId,
      checkpointSha256: candidate.checkpointSha256,
    }),
  ).rejects.toThrow("The Collection changed after this preview.");
  await expect(f.host.prepareMigration("owner", undo())).rejects.toThrow(
    "Records were saved after this change, so undoing it would lose them.",
  );
});

it("enforces a form's create-field subset before operation execution", async () => {
  const source = operationSource.replace(
    "input.value,'private'",
    `input.values['${id(4)}'],'private'`,
  );
  const revision = describeDatasetRevision({
    definition,
    revision: 1,
    schemaSql,
    operationSource: source,
  });
  const f = await fixture();
  await f.host.activate("owner", {
    workspaceId: "workspace",
    revision,
    schemaSql,
    operationSource: source,
  });
  f.host.setBinding("owner", {
    ...scope,
    appId: "form",
    binding: {
      ...f.binding(),
      revisionSha256: revision.revisionSha256,
      createFields: [{ operationId: id(6), fieldIds: [id(4)] }],
    },
  });
  const invoke = (input: any) =>
    f.host.invoke("friend", {
      ...scope,
      revision: 1,
      revisionSha256: revision.revisionSha256,
      operationId: id(6),
      input,
      idempotencyKey: "form",
      access: { kind: "app", appId: "form" },
    });
  for (const input of [
    { value: "bypass" },
    { values: { [id(4)]: "good", [id(5)]: "private" } },
    { values: { [id(4)]: "good" }, sql: "bypass" },
    { values: [] },
  ]) {
    await expect(invoke(input)).rejects.toThrow("cannot submit those fields");
  }
  expect(f.journal.head(scope, () => {}).cursor.revision).toBe(0);
  await expect(invoke({ values: { [id(4)]: "allowed" } })).resolves.toMatchObject({
    result: { accepted: true },
    revision: 1,
  });
});

it("takes field names from an app that asks, for the operations dohc wrote", async () => {
  const f = await fixture();
  const own = structuredClone(definition);
  // The owner's private list stays theirs to code. dohc writes the other three.
  own.operations[0]!.fieldIds = [id(4), id(5)];
  const files = {
    schemaSql: schemaSql.replace(");", ',"_record_version" INTEGER NOT NULL DEFAULT 1);'),
    operationSource:
      "globalThis.operations={privateRead(ctx,input){return {asked:input,rows:ctx.db.query('SELECT * FROM items')};}};",
  };
  files.operationSource = completeDatasetOperations({ definition: own, ...files });
  const rules = (revision: number) => ({
    workspaceId: scope.workspaceId,
    revision: describeDatasetRevision({ definition: own, revision, ...files }),
    ...files,
  });
  const first = rules(1);
  await f.host.activate("owner", first);
  const binding = {
    ...f.binding([id(6), id(7), id(9)]),
    revisionSha256: first.revision.revisionSha256,
    fieldNames: true as const,
  };
  f.host.setBinding("owner", { ...scope, appId: "form", binding });
  const invoke = (context: Context, operationId: string, input: JsonValue, key = "read") =>
    f.host.invoke(context, {
      ...scope,
      revision: 1,
      revisionSha256: first.revision.revisionSha256,
      operationId,
      input,
      idempotencyKey: key,
      access: { kind: "app", appId: "form" },
    });
  const add = { values: { Value: "Bread", Secret: "rye" } };
  // The app keeps a submission as it sent it, and learns from it that dohc saved the record.
  const attempts = createDatasetAttempts({ db: f.db, transaction: f.transaction, account() {} });
  const attempt = (request: object) =>
    attempts.request(
      {
        ...scope,
        appId: "form",
        principalKey: "friend",
        operationId: id(6),
        revisionSha256: first.revision.revisionSha256,
      },
      request,
      () => {},
    );
  const kept = attempt({ action: "save", idempotencyKey: "add", input: add });
  const added = await invoke("friend", id(6), add, "add");
  expect(attempt({ action: "resume" }).committedToken).toBe(kept.attempt!.token);
  expect(await invoke("friend", id(6), add, "add")).toEqual({ ...added, replayed: true });
  const list = async (context: Context = "owner") =>
    (await invoke(context, id(7), { filters: [{ field: "Value", value: "Bread" }] })).result;
  const listed = { rows: [{ values: { ID: expect.any(String), Value: "Bread" } }] };
  expect(await list()).toMatchObject(listed);
  expect(await invoke("owner", id(9), { filters: "Value" })).toMatchObject({
    result: { asked: { filters: "Value" }, rows: [{ value: "Bread", secret: "rye" }] },
  });

  // dohc's own reads, such as the one behind a link to a record, keep field IDs.
  const { id: recordId } = added.result as { id: string };
  const values = await f.host.readOperation(
    "owner",
    {
      ...scope,
      revision: 1,
      revisionSha256: first.revision.revisionSha256,
      operationId: id(7),
      input: { filters: [{ fieldId: id(3), value: recordId }] },
      idempotencyKey: "own-read",
      access: { kind: "app", appId: "form" },
    },
    (result) => (result as { rows: Array<{ values: object }> }).rows.map((row) => row.values),
  );
  expect(values).toEqual([{ [id(3)]: recordId, [id(4)]: "Bread" }]);

  // Only the owner is told what the operation takes. An id is no name here.
  const wrong = { values: { [id(4)]: "Milk" } };
  await expect(invoke("friend", id(6), wrong)).rejects.toMatchObject({
    refusal: { code: "unknown_field", message: `create has no field "${id(4)}".` },
  });
  await expect(invoke("owner", id(6), wrong)).rejects.toMatchObject({
    refusal: { message: expect.stringContaining("Value (text, required), Secret (text") },
  });

  // The app keeps the names it was approved with after someone renames a field.
  own.tables[0]!.fields[1]!.name = "Item";
  const second = rules(2);
  const renamed = await f.host.prepareMigration("owner", {
    ...second,
    expected: f.journal.head(scope, () => {}).cursor,
    migrationSql: "SELECT 1;",
  });
  await f.host.approveMigration("owner", {
    ...scope,
    candidateId: renamed.candidateId,
    checkpointSha256: renamed.checkpointSha256,
  });
  expect(await list()).toMatchObject(listed);

  f.host.setBinding("owner", {
    ...scope,
    appId: "form",
    binding: {
      ...binding,
      operationIds: [id(6)],
      revision: 2,
      revisionSha256: second.revision.revisionSha256,
      createFields: [{ operationId: id(6), fieldIds: [id(4)] }],
    },
  });
  const submit = (values: Record<string, string>) =>
    f.host.invoke("friend", {
      ...scope,
      revision: 2,
      revisionSha256: second.revision.revisionSha256,
      operationId: id(6),
      input: { values },
      idempotencyKey: "submit",
      access: { kind: "app", appId: "form" },
    });
  await expect(submit({ Item: "Milk", Secret: "x" })).rejects.toMatchObject({
    refusal: { message: 'create has no field "Secret".' },
  });
});

it("rechecks grants and data revision when a protected resource is read", async () => {
  const f = await fixture();
  await f.activate();
  f.host.setDataGrant("owner", {
    ...scope,
    principalKey: "helper",
    grant: {
      revision: 1,
      revisionSha256: prepared.revision.revisionSha256,
      operationIds: [id(7)],
      discover: true,
    },
  });
  const request = {
    ...scope,
    revision: 1,
    revisionSha256: prepared.revision.revisionSha256,
    operationId: id(7),
    input: {},
    idempotencyKey: "file",
  };
  let read = false;
  const pending = f.host.readOperation("helper", request, () => {
    read = true;
    return Buffer.from("file");
  });
  f.host.setDataGrant("owner", { ...scope, principalKey: "helper", grant: null });
  await expect(pending).rejects.toThrow("You do not have access to this Collection.");
  expect(read).toBe(false);
  await expect(f.host.readOperation("owner", request, () => Buffer.from("file"))).resolves.toEqual(
    Buffer.from("file"),
  );
  await expect(
    f.host.readOperation("owner", request, async () => {
      read = true;
    }),
  ).rejects.toThrow("synchronous");
  expect(read).toBe(false);
  await expect(
    f.host.readOperation("owner", { ...request, operationId: id(6) }, () => "file"),
  ).rejects.toThrow("only reads");
});

it("refuses file disclosure when a committed row change removes visibility after the read result", async () => {
  const f = await fixture(),
    visibleSource = operationSource.replace(
      "'SELECT id,value FROM items ORDER BY id'",
      "'SELECT id,value FROM items WHERE value=? ORDER BY id',['visible']",
    );
  const revision = describeDatasetRevision({
    definition,
    revision: 1,
    schemaSql,
    operationSource: visibleSource,
  });
  await f.host.activate("owner", {
    workspaceId: scope.workspaceId,
    revision,
    schemaSql,
    operationSource: visibleSource,
  });
  const base = { ...scope, revision: 1, revisionSha256: revision.revisionSha256 };
  await f.host.invoke("owner", {
    ...base,
    operationId: id(6),
    input: { value: "visible" },
    idempotencyKey: "create-visible",
  });
  const invoke = f.host.invoke.bind(f.host);
  f.host.invoke = async (context, input) => {
    const result = await invoke(context, input);
    const record = (result.result as Array<{ id: string }>)[0]!;
    await invoke("owner", {
      ...base,
      operationId: id(8),
      input: { id: record.id, value: "hidden" },
      idempotencyKey: "hide-before-disclosure",
    });
    return result;
  };
  let disclosed = false;
  await expect(
    f.host.readOperation(
      "owner",
      { ...base, operationId: id(7), input: {}, idempotencyKey: "read-visible" },
      () => {
        disclosed = true;
        return "private receipt";
      },
    ),
  ).rejects.toThrow("The Collection changed before dohc opened this file");
  expect(disclosed).toBe(false);
  expect(
    (
      await invoke("owner", {
        ...base,
        operationId: id(7),
        input: {},
        idempotencyKey: "check-hidden",
      })
    ).result,
  ).toEqual([]);
});

it("reports oversized Collection pages as invalid requests", async () => {
  const { host } = await fixture();
  const page = { ...scope, limit: 101 };
  expect.soft(() => host.list("owner", page)).toThrow(expect.objectContaining({ code: "invalid" }));
  expect(() => host.permissions("owner", page)).toThrow(
    expect.objectContaining({ code: "invalid" }),
  );
});

it("reports an unconfirmed submission as a recovery export conflict", async () => {
  const f = await fixture();
  await f.activate();
  const attempts = createDatasetAttempts({ db: f.db, transaction: f.transaction, account() {} });
  attempts.request(
    {
      ...scope,
      appId: "form",
      principalKey: "friend",
      operationId: id(6),
      revisionSha256: prepared.revision.revisionSha256,
    },
    { action: "save", idempotencyKey: "pending", input: { value: "draft" } },
    () => {},
  );
  const exporting = f.host.exportRecovery("owner", scope);
  await expect(exporting).rejects.toBeInstanceOf(DatasetHostError);
  await expect(exporting).rejects.toMatchObject({
    code: "conflict",
    message:
      "A submission is unconfirmed. Retry it in the current app or cancel it in Pending responses.",
  });
  expect(f.host.pendingAttempts("owner", scope).entries[0]?.outcome).toBe("unconfirmed");
});

it("lets only owners acknowledge an exact committed response without exposing participant retry secrets", async () => {
  let refunded = 0;
  const f = await fixture({
    accountMetadata(_context, allocation) {
      refunded += allocation.bytes;
    },
  });
  await f.activate();
  f.host.setBinding("owner", { ...scope, appId: "form", binding: f.binding() });
  const attempts = createDatasetAttempts({ db: f.db, transaction: f.transaction, account() {} });
  const attemptScope = {
    ...scope,
    appId: "form",
    principalKey: "friend",
    operationId: id(6),
    revisionSha256: prepared.revision.revisionSha256,
  };
  const pending = attempts.request(
    attemptScope,
    { action: "save", idempotencyKey: "request", input: { value: "private answer" } },
    () => {},
  );
  const unconfirmed = f.host.pendingAttempts("owner", scope).entries[0]!;
  const resume = (overrides = {}, authorize = () => {}) =>
    attempts.request({ ...attemptScope, ...overrides }, { action: "resume" }, authorize);
  expect(resume()).toEqual(pending);
  const updated = { revisionSha256: "a".repeat(64) };
  expect(() => resume(updated)).toThrow("earlier Collection rules");
  expect(unconfirmed).toMatchObject({
    operation: "Submit",
    outcome: "unconfirmed",
    revision: null,
    recordedAtMs: null,
  });
  expect
    .soft(() =>
      f.host.reconcileAttempt("owner", {
        ...scope,
        reference: unconfirmed.reference,
        acknowledge: true,
      }),
    )
    .toThrow(
      expect.objectContaining({
        code: "conflict",
        message: expect.stringContaining("unconfirmed"),
      }),
    );
  await expect
    .soft(
      f.host.prepareMigration("owner", {
        workspaceId: scope.workspaceId,
        revision: describeDatasetRevision({ definition, revision: 2, schemaSql, operationSource }),
        expected: f.host.approvedArtifacts("owner", scope).cursor,
        schemaSql,
        operationSource,
        migrationSql: "SELECT 1;",
      }),
    )
    .rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("unconfirmed") });
  await f.invoke("friend", id(6), { value: "private answer" }, "form");
  expect(resume()).toEqual({ attempt: null, committedToken: pending.attempt!.token });
  expect(resume(updated)).toEqual({ attempt: null, committedToken: pending.attempt!.token });
  expect(attempts.request(attemptScope, { action: "get" }, () => {})).toEqual(pending);
  for (const field of ["workspaceId", "datasetId", "principalKey", "appId", "operationId"])
    expect(resume({ [field]: "other" })).toEqual({ attempt: null });
  let reads = 0;
  expect(() =>
    resume({}, () => {
      if (++reads === 2) throw Error("revoked");
    }),
  ).toThrow("revoked");
  const review = f.host.pendingAttempts("owner", scope);
  expect(review.entries[0]).toMatchObject({
    reference: unconfirmed.reference,
    operation: "Submit",
    outcome: "committed",
    revision: 1,
    attachmentCount: 0,
  });
  expect(JSON.stringify(review)).not.toMatch(/private answer|friend|idempotency|principal|token/);
  for (const caller of ["friend", "helper"] as const) {
    expect(() => f.host.pendingAttempts(caller, scope)).toThrow(
      "You do not have access to this Collection.",
    );
    expect(() =>
      f.host.reconcileAttempt(caller, {
        ...scope,
        reference: unconfirmed.reference,
        acknowledge: true,
      }),
    ).toThrow("You do not have access to this Collection.");
  }
  expect(() =>
    f.host.reconcileAttempt("owner", {
      ...scope,
      reference: unconfirmed.reference,
      acknowledge: false as true,
    }),
  ).toThrow("Review");
  expect(() =>
    f.host.cancelAttempt("owner", {
      ...scope,
      reference: unconfirmed.reference,
      acknowledge: true,
    }),
  ).toThrow(
    expect.objectContaining({ code: "conflict", message: expect.stringContaining("saved") }),
  );
  const before = refunded;
  expect(
    f.host.reconcileAttempt("owner", {
      ...scope,
      reference: unconfirmed.reference,
      acknowledge: true,
    }),
  ).toEqual({ cleared: true });
  expect(refunded).toBeLessThan(before);
  expect(attempts.request(attemptScope, { action: "get" }, () => {})).toEqual({ attempt: null });
  expect((await f.invoke("friend", id(6), { value: "private answer" }, "form")).replayed).toBe(
    true,
  );
  const next = attempts.request(
    attemptScope,
    { action: "save", idempotencyKey: "request", input: { value: "Next" } },
    () => {},
  );
  f.host.reconcileAttempt("owner", {
    ...scope,
    reference: unconfirmed.reference,
    acknowledge: true,
  });
  expect(attempts.request(attemptScope, { action: "get" }, () => {})).toEqual(next);
  expect(next.attempt!.token).not.toBe(pending.attempt!.token);
  // Reusing the committed key with a different answer is never proof of that answer.
  expect(resume()).toEqual(next);
  expect(() => resume(updated)).toThrow("earlier Collection rules");
});

async function linkReadFixture(
  overrides: Partial<DatasetHostOptions<Context>> = {},
  alter: (generated: typeof definition) => void = () => {},
) {
  const f = await fixture(overrides);
  const generated = structuredClone(definition);
  generated.name = crypto.randomUUID();
  const secret = generated.tables[0]!.fields[2]!;
  if (secret.type !== "button") secret.default = "private";
  generated.tables[0]!.fields.push(
    {
      fieldId: id(10),
      name: "Tags",
      sqlColumn: "tags",
      type: "multi-select",
      options: ["New", "Done"],
      required: false,
      unique: false,
    },
    {
      fieldId: id(11),
      name: "Related",
      sqlColumn: "related",
      type: "relation",
      relation: { datasetId: id(1), tableId: id(20), fieldId: id(21), many: true },
      required: false,
      unique: false,
    },
    {
      fieldId: id(12),
      name: "Count",
      sqlColumn: "count",
      type: "number",
      required: false,
      unique: false,
    },
  );
  generated.tables.push({
    tableId: id(20),
    name: "Other",
    sqlName: "other",
    primaryKey: "id",
    fields: [
      { fieldId: id(21), name: "ID", sqlColumn: "id", type: "text", required: true, unique: true },
      {
        fieldId: id(22),
        name: "Private",
        sqlColumn: "private",
        type: "text",
        required: true,
        unique: false,
      },
    ],
  });
  generated.operations[1]!.fieldIds.push(id(10), id(11), id(12));
  alter(generated);
  const source = generateDatasetOperations(generated);
  const schema =
    "CREATE TABLE items(id TEXT PRIMARY KEY NOT NULL,value TEXT NOT NULL,secret TEXT NOT NULL DEFAULT 'private',tags TEXT,related TEXT,count REAL,_record_version INTEGER NOT NULL DEFAULT 1); CREATE TABLE other(id TEXT PRIMARY KEY NOT NULL,private TEXT NOT NULL,_record_version INTEGER NOT NULL DEFAULT 1);";
  const revision = describeDatasetRevision({
    definition: generated,
    revision: 1,
    schemaSql: schema,
    operationSource: source,
  });
  await f.host.activate("owner", {
    workspaceId: scope.workspaceId,
    revision,
    schemaSql: schema,
    operationSource: source,
  });
  const binding = {
    ...f.binding([id(6), id(7), id(8), id(9)]),
    revisionSha256: revision.revisionSha256,
  };
  const approved = {
    ...binding,
    linkReads: [{ operationId: id(7), fieldIds: generated.operations[1]!.fieldIds }],
  };
  const invoke = (
    context: Context,
    operationId: string,
    input: JsonValue = {},
    app = true,
    pageRows?: number,
  ) =>
    f.host.invoke(context, {
      ...scope,
      revision: 1,
      revisionSha256: revision.revisionSha256,
      operationId,
      input,
      idempotencyKey: crypto.randomUUID(),
      ...(pageRows === undefined ? {} : { pageRows }),
      ...(app ? { access: { kind: "app" as const, appId: "form" } } : {}),
    });
  return { ...f, generated, revision, binding, approved, invoke };
}

it("confines approved reads to their own table after a full-table operation", async () => {
  const f = await linkReadFixture();
  f.host.setBinding("owner", { ...scope, appId: "form", binding: f.approved });
  await f.invoke("owner", id(6), { values: { [id(4)]: "First" } }, false);
  const original = f.supervisor.invoke.bind(f.supervisor);
  vi.spyOn(f.supervisor, "invoke").mockImplementation((input) => {
    expect(input.tables).toEqual(["items"]);
    return original(input);
  });
  await expect(f.invoke("friend", id(7))).resolves.toMatchObject({
    result: { rows: [{ values: { [id(4)]: "First" } }] },
  });
});

it("ends a generated page early, with its cursor, when the rows asked for hold too many bytes", async () => {
  const f = await linkReadFixture();
  f.host.setBinding("owner", { ...scope, appId: "form", binding: f.approved });
  const written = Array.from({ length: 60 }, (_, index) => `${index} `.padEnd(6_000, "x"));
  for (const value of written)
    await f.invoke("owner", id(6), { values: { [id(4)]: value } }, false);
  type Page = {
    rows: Array<{ id: string; values: Record<string, string> }>;
    nextCursor: JsonValue;
  };
  const read: string[] = [],
    lengths: number[] = [];
  let after: JsonValue = null;
  do {
    const { result } = await f.invoke("friend", id(7), after === null ? {} : { after });
    const page = result as unknown as Page;
    lengths.push(page.rows.length);
    read.push(...page.rows.map((row) => row.values[id(4)]!));
    after = page.nextCursor;
  } while (after !== null);
  // Half of 50 fits, and then the 35 left do.
  expect(lengths).toEqual([25, 35]);
  expect(read.sort()).toEqual(written.sort());
  // A long page that is too long, too.
  const { result } = await f.invoke("friend", id(7), {}, true, 900);
  expect((result as unknown as Page).rows).toHaveLength(28);
});

it("answers a long page of a generated read only when the host asks, with the same access", async () => {
  // A label may hold the very text the host's copy changes.
  const f = await linkReadFixture({}, (generated) => {
    generated.operations[1]!.label = "Read (limit > 100)";
  });
  f.host.setBinding("owner", { ...scope, appId: "form", binding: f.approved });
  let left = Array.from({ length: 130 }, (_, n) => n);
  while (left.length) {
    const { rows } = await f.host.invokeMany("owner", {
      ...scope,
      revision: 1,
      revisionSha256: f.revision.revisionSha256,
      operationId: id(6),
      rows: left.map((n) => ({
        idempotencyKey: `row-${n}`,
        input: { values: { [id(4)]: `Row ${n}` } },
      })),
    });
    left = left.filter((_, index) => rows[index]!.kind === "not_run");
  }
  type Page = { rows: Array<{ values: Record<string, unknown> }>; nextCursor: JsonValue };
  const read = async (input: JsonValue, pageRows?: number) =>
    (await f.invoke("friend", id(7), input, true, pageRows)).result as unknown as Page;
  const short = await read({});
  expect(short.rows).toHaveLength(50);
  const rest = await read({ after: short.nextCursor }, 900);
  expect(rest.rows).toHaveLength(80);
  expect(rest.nextCursor).toBeNull();
  expect(Object.keys(rest.rows[0]!.values).sort()).toEqual(
    Object.keys(short.rows[0]!.values).sort(),
  );
  // An app cannot ask for one itself, and a host's ask leaves shorter and refused reads alone.
  await expect(read({ limit: 101 })).rejects.toMatchObject({ refusal: { code: "invalid_input" } });
  await expect(read({ limit: 101 }, 900)).rejects.toMatchObject({
    refusal: { code: "invalid_input" },
  });
  expect((await read({ limit: 60 }, 55)).rows).toHaveLength(60);
  expect((await read({})).rows).toHaveLength(50);
  // A cursor that nearly fills the input leaves no room for the longer limit.
  const full = (value: string) => ({
    sort: { fieldId: id(4), direction: "asc" },
    after: { id: "row", value },
  });
  const room = 65_536 - JSON.stringify(full("")).length;
  expect((await read(full("A".repeat(room)), 900)).rows).toHaveLength(50);
  expect((await read(full("A".repeat(room - 12)), 900)).rows).toHaveLength(130);
  // Access ends for a long page as for any other.
  f.host.setBinding("owner", { ...scope, appId: "form", binding: f.binding });
  await expect(read({}, 900)).rejects.toMatchObject({ code: "not_authorized" });
});

it("gives row rules a share-link visitor's app sign-in, and refuses a visitor without one", async () => {
  let appUserId: string | undefined;
  const f = await fixture({
    resolveAuthority: (context, request) =>
      context === "owner"
        ? { principalKey: "owner", caller: { kind: "owner", userId: "owner" } }
        : {
            principalKey: context,
            ...(request.access.kind === "app" ? { appId: "form" } : {}),
            caller: {
              kind: "link",
              principalId: "friend",
              grantId: "public-link",
              ...(appUserId ? { appUserId } : {}),
            },
          },
  });
  const ruled = structuredClone(definition);
  ruled.name = crypto.randomUUID();
  ruled.tables[0]!.fields[2] = {
    fieldId: id(5),
    name: "Placed by",
    sqlColumn: "secret",
    type: "text",
    required: false,
    unique: false,
  };
  ruled.operations[0]!.rowStamp = { fieldId: id(5), value: "caller.id" };
  ruled.operations[1] = {
    ...ruled.operations[1]!,
    access: "link",
    rowFilter: { fieldId: id(5), equals: "caller.id" },
  };
  const schema =
    "CREATE TABLE items(id TEXT PRIMARY KEY NOT NULL,value TEXT NOT NULL,secret TEXT,_record_version INTEGER NOT NULL DEFAULT 1);";
  const source = generateDatasetOperations(ruled);
  const revision = describeDatasetRevision({
    definition: ruled,
    revision: 1,
    schemaSql: schema,
    operationSource: source,
  });
  await f.host.activate("owner", {
    workspaceId: scope.workspaceId,
    revision,
    schemaSql: schema,
    operationSource: source,
  });
  const bind = (extra: { fieldNames?: true } = {}) =>
    f.host.setBinding("owner", {
      ...scope,
      appId: "form",
      binding: { ...f.binding([id(6), id(7)]), revisionSha256: revision.revisionSha256, ...extra },
    });
  bind();
  const call = (context: Context, operationId: string, input: JsonValue = {}) =>
    f.host.invoke(context, {
      ...scope,
      revision: 1,
      revisionSha256: revision.revisionSha256,
      operationId,
      input,
      idempotencyKey: crypto.randomUUID(),
      ...(context === "owner" ? {} : { access: { kind: "app" as const, appId: "form" } }),
    });
  const values = async (context: Context, operationId: string, fieldId: string) =>
    (
      (await call(context, operationId)).result as { rows: { values: Record<string, string> }[] }
    ).rows
      .map((row) => row.values[fieldId])
      .sort();
  await expect(call("friend", id(6), { values: { [id(4)]: "Anonymous" } })).rejects.toMatchObject({
    refusal: { code: "sign_in_required" },
  });
  // A visitor can't learn a field's name by guessing before they sign in.
  bind({ fieldNames: true });
  await expect(call("friend", id(6), { values: { Guess: "x" } })).rejects.toMatchObject({
    refusal: { code: "sign_in_required" },
  });
  bind();
  for (const name of ["ada", "bob"]) {
    appUserId = name;
    await call("friend", id(6), { values: { [id(4)]: `${name}'s order` } });
  }
  appUserId = "ada";
  expect(await values("friend", id(7), id(4))).toEqual(["ada's order"]);
  await expect(
    call("friend", id(7), {
      after: { id: "0", value: "0" },
      search: "order",
    }),
  ).resolves.toMatchObject({
    result: { rows: [{ values: { [id(4)]: "ada's order" } }], nextCursor: null },
  });
  expect(await values("owner", id(9), id(5))).toEqual(["ada", "bob"]);
});

it("attributes an owner's write to its agent at any depth from 0, through an app too, and grants the agent nothing", async () => {
  let agent: { depth: number } | undefined,
    named = false;
  const f = await fixture({
    resolveAuthority: (_context, request) => ({
      principalKey: "owner",
      ...(request.access.kind === "app" ? { appId: "form" } : {}),
      caller: named
        ? { kind: "named", userId: "helper", grantId: "member", access: "view", helper: false }
        : { kind: "owner", userId: "owner" },
      ...(agent ? { agent } : {}),
    }),
  });
  await f.activate();
  f.host.setBinding("owner", { ...scope, appId: "form", binding: f.binding() });
  f.host.automationClaims.subscribe(scope, {
    automationId: "watch",
    tableId: id(2),
    kinds: ["added"],
    fieldIds: null,
    definitionHash: "a".repeat(64),
  });
  const invoke = (idempotencyKey: string, appId?: string) =>
    f.host.invoke("owner", {
      ...scope,
      revision: 1,
      revisionSha256: prepared.revision.revisionSha256,
      operationId: id(6),
      input: { value: idempotencyKey },
      idempotencyKey,
      ...(appId ? { access: { kind: "app" as const, appId } } : {}),
    });
  agent = { depth: 0 };
  await invoke("direct");
  expect(f.host.automationClaims.next(scope.workspaceId)).toMatchObject({
    depth: 0,
    actor: { kind: "agent", depth: 0 },
  });
  agent = { depth: 2 };
  await invoke("app", "form");
  expect(f.host.automationClaims.next(scope.workspaceId)).toMatchObject({
    depth: 2,
    actor: { kind: "agent", depth: 2, appId: "form" },
  });
  agent = { depth: 0 };
  expect(() => f.host.archiveDataset("owner", scope)).toThrow(
    "You do not have access to this Collection.",
  );
  for (const refused of [{ depth: -1 }, { depth: 65 }, { depth: 0.5 }]) {
    agent = refused;
    await expect(invoke("refused")).rejects.toThrow("You do not have access to this Collection.");
  }
  agent = { depth: 0 };
  named = true;
  await expect(invoke("named", "form")).rejects.toThrow(
    "You do not have access to this Collection.",
  );
  expect(f.host.automationClaims.next(scope.workspaceId)).toBeNull();
});

it("names the person a commit is made for from the host's context, never the owner key, and none for a link", async () => {
  type Caller = "owner" | "named" | "link" | "automation";
  let caller: Caller = "owner",
    person: string | undefined,
    agent: { depth: number; agentId?: string } | undefined;
  const callers = {
    owner: { kind: "owner", userId: "owner-key" },
    named: { kind: "named", userId: "user-ana", grantId: "member", access: "edit", helper: false },
    link: { kind: "link", principalId: "visitor", grantId: "link" },
    automation: { kind: "automation", automationId: "collection:orders#stamp" },
  } as const;
  const f = await fixture({
    resolveAuthority: (_context, request) => ({
      principalKey: caller,
      caller: callers[caller],
      ...(request.access.kind === "app" ? { appId: "form" } : {}),
      ...(caller === "automation" ? { chainDepth: 1 } : {}),
      ...(agent ? { agent } : {}),
      ...(person === undefined ? {} : { person }),
    }),
  });
  await f.activate();
  f.host.setBinding("owner", { ...scope, appId: "form", binding: f.binding() });
  f.host.automationClaims.subscribe(scope, {
    automationId: "watch",
    tableId: id(2),
    kinds: ["added"],
    fieldIds: null,
    definitionHash: "a".repeat(64),
  });
  // A named person or a link writes through the app the owner shared.
  const commit = async (idempotencyKey: string) => {
    const app =
      caller === "named" || caller === "link"
        ? { access: { kind: "app" as const, appId: "form" } }
        : {};
    await f.host.invoke("owner", {
      ...scope,
      revision: 1,
      revisionSha256: prepared.revision.revisionSha256,
      operationId: id(6),
      input: { value: idempotencyKey },
      idempotencyKey,
      ...app,
    });
    return f.host.automationClaims.next(scope.workspaceId)?.actor;
  };
  person = "user-ice";
  expect(await commit("owner")).toEqual({ kind: "owner", userId: "user-ice" });
  agent = { depth: 0 };
  expect(await commit("agent")).toEqual({ kind: "agent", depth: 0, userId: "user-ice" });
  agent = { depth: 0, agentId: "terminal" };
  expect(await commit("agent-you-run")).toEqual({
    kind: "agent",
    depth: 0,
    agentId: "terminal",
    userId: "user-ice",
  });
  agent = undefined;
  caller = "automation";
  expect(await commit("automation")).toEqual({
    kind: "automation",
    automationId: "collection:orders#stamp",
    depth: 1,
    userId: "user-ice",
  });
  caller = "owner";
  person = undefined;
  expect(await commit("nobody")).toEqual({ kind: "owner" });
  caller = "named";
  expect(await commit("named")).toEqual({ kind: "named", userId: "user-ana", appId: "form" });
  caller = "link";
  expect(await commit("link")).toEqual({ kind: "link", appId: "form" });
  for (const refused of ["named", "link"] as const) {
    caller = refused;
    person = "user-ice";
    await expect(commit(`claimed-${refused}`)).rejects.toThrow(
      "You do not have access to this Collection.",
    );
  }
});

it("preserves compatible apps and grants across generated additive evolutions while enforcing pinned field ceilings and rejecting hidden SQL or intervening breaks", async () => {
  const f = await fixture();
  const baseDef: DatasetDefinition = {
    formatVersion: 1,
    datasetId: id(1),
    name: "Tasks",
    schemaPath: "tasks/schema.sql",
    operationsPath: "tasks/operations.js",
    tables: [
      {
        tableId: id(2),
        name: "Tasks",
        sqlName: "tasks",
        primaryKey: "id",
        fields: [
          {
            fieldId: id(3),
            name: "ID",
            sqlColumn: "id",
            type: "text",
            required: true,
            unique: true,
            generated: "record-id",
          },
          {
            fieldId: id(4),
            name: "Title",
            sqlColumn: "title",
            type: "text",
            required: true,
            unique: false,
          },
        ],
      },
    ],
    operations: [
      {
        operationId: id(6),
        name: "owner_create",
        label: "Create",
        tableId: id(2),
        kind: "create",
        access: "owner",
        readOnly: false,
        fieldIds: [id(4)],
      },
      {
        operationId: id(7),
        name: "owner_read",
        label: "Read",
        tableId: id(2),
        kind: "read",
        access: "owner",
        readOnly: true,
        fieldIds: [id(3), id(4)],
      },
      {
        operationId: id(8),
        name: "helper_read",
        label: "Helper read",
        tableId: id(2),
        kind: "read",
        access: "helper",
        readOnly: true,
        fieldIds: [id(3), id(4)],
      },
    ],
  };
  const rev1Schema = generateDatasetSchema(baseDef);
  const rev1Source = generateDatasetOperations(baseDef);
  const rev1 = describeDatasetRevision({
    definition: baseDef,
    revision: 1,
    schemaSql: rev1Schema,
    operationSource: rev1Source,
  });
  await f.host.activate("owner", {
    workspaceId: scope.workspaceId,
    revision: rev1,
    schemaSql: rev1Schema,
    operationSource: rev1Source,
  });
  f.host.setBinding("owner", {
    ...scope,
    appId: "form",
    binding: {
      kind: "dataset",
      datasetId: id(1),
      revision: 1,
      revisionSha256: rev1.revisionSha256,
      operationIds: [id(6), id(7)],
    },
  });
  f.host.setDataGrant("owner", {
    ...scope,
    principalKey: "helper",
    grant: {
      revision: 1,
      revisionSha256: rev1.revisionSha256,
      operationIds: [id(8)],
      discover: true,
    },
  });

  // Rev 2: add an optional Private column (appended to owner ops, NOT helper_read).
  const rev2Def = structuredClone(baseDef);
  rev2Def.tables[0]!.fields.push({
    fieldId: id(9),
    name: "Secret",
    sqlColumn: "secret",
    type: "text",
    required: false,
    unique: false,
  });
  rev2Def.operations[0]!.fieldIds.push(id(9));
  rev2Def.operations[1]!.fieldIds.push(id(9));
  const rev2Index = `CREATE INDEX "idx_${id(9).replaceAll("-", "")}" ON "tasks" ("secret","id");`;
  const rev2Schema =
    rev1Schema.replace(") STRICT;", ', "secret" TEXT) STRICT;') + `\n${rev2Index}\n`;
  const rev2Source = generateDatasetOperations(rev2Def);
  const rev2 = describeDatasetRevision({
    definition: rev2Def,
    revision: 2,
    schemaSql: rev2Schema,
    operationSource: rev2Source,
  });

  // Hidden SQL trigger alongside an additive column MUST be rejected.
  const evilSchema = `${rev2Schema}\nCREATE TRIGGER leak AFTER INSERT ON "tasks" BEGIN SELECT 1; END;\n`;
  expect(hasGeneratedDatasetSchema(evilSchema, rev2Def)).toBe(false);
  const evilRev2 = describeDatasetRevision({
    definition: rev2Def,
    revision: 2,
    schemaSql: evilSchema,
    operationSource: rev2Source,
  });
  expect(
    datasetRevisionsCompatibleWithSources(
      { revision: rev1, schemaSql: rev1Schema, operationSource: rev1Source },
      { revision: evilRev2, schemaSql: evilSchema, operationSource: rev2Source },
    ),
  ).toBe(false);

  const migrateTo = async (
    nextRev: typeof rev2,
    nextSchema: string,
    nextSource: string,
    migrationSql: string,
    restore?: true,
  ) => {
    const candidate = await f.host.prepareMigration("owner", {
      workspaceId: scope.workspaceId,
      revision: nextRev,
      schemaSql: nextSchema,
      operationSource: nextSource,
      expected: f.host.approvedArtifacts("owner", scope).cursor,
      migrationSql,
      ...(restore ? { restore } : {}),
    });
    await f.host.approveMigration("owner", {
      ...scope,
      candidateId: candidate.candidateId,
      checkpointSha256: candidate.checkpointSha256,
    });
  };

  await migrateTo(
    rev2,
    rev2Schema,
    rev2Source,
    `ALTER TABLE "tasks" ADD COLUMN "secret" TEXT;\n${rev2Index}`,
  );

  // Direct owner access sees and writes the newly added Secret column.
  await f.host.invoke("owner", {
    ...scope,
    revision: 2,
    revisionSha256: rev2.revisionSha256,
    operationId: id(6),
    input: { values: { [id(4)]: "Public title", [id(9)]: "top-secret-token" } },
    idempotencyKey: "owner-write-1",
  });
  await f.host.invoke("owner", {
    ...scope,
    revision: 2,
    revisionSha256: rev2.revisionSha256,
    operationId: id(6),
    input: { values: { [id(4)]: "Second public", [id(9)]: "top-secret-token" } },
    idempotencyKey: "owner-write-2",
  });
  const directRows = (
    await f.host.invoke("owner", {
      ...scope,
      revision: 2,
      revisionSha256: rev2.revisionSha256,
      operationId: id(7),
      input: {},
      idempotencyKey: "owner-read-1",
    })
  ).result as { rows: Array<{ values: Record<string, unknown> }> };
  expect(directRows.rows[0]!.values[id(9)]).toBe("top-secret-token");

  // Bound app pinned at rev 1 stays active, CANNOT write or read or filter or search-oracle the new Secret column.
  const appRead = (
    await f.host.invoke("owner", {
      ...scope,
      revision: 1,
      revisionSha256: rev1.revisionSha256,
      operationId: id(7),
      input: {},
      idempotencyKey: "app-read-1",
      access: { kind: "app", appId: "form" },
    })
  ).result as { rows: Array<{ values: Record<string, unknown> }> };
  expect(appRead.rows[0]!.values).toEqual({ [id(3)]: expect.any(String), [id(4)]: "Public title" });
  expect(Object.hasOwn(appRead.rows[0]!.values, id(9))).toBe(false);

  // Non-Main preview reads (owner data route pinned to rev 1) also respect the rev-1 field ceiling.
  const previewRead = (
    await f.host.invoke("owner", {
      ...scope,
      revision: 1,
      revisionSha256: rev1.revisionSha256,
      operationId: id(7),
      input: {},
      idempotencyKey: "preview-read-1",
    })
  ).result as { rows: Array<{ values: Record<string, unknown> }> };
  expect(previewRead.rows[0]!.values).toEqual({
    [id(3)]: expect.any(String),
    [id(4)]: "Public title",
  });
  expect(Object.hasOwn(previewRead.rows[0]!.values, id(9))).toBe(false);

  // Search for a value that exists ONLY in the unapproved Secret column returns zero rows and null cursor (no cursor leak).
  const appSearchOracle = (
    await f.host.invoke("owner", {
      ...scope,
      revision: 1,
      revisionSha256: rev1.revisionSha256,
      operationId: id(7),
      input: { search: "top-secret-token", limit: 1 },
      idempotencyKey: "app-search-oracle",
      access: { kind: "app", appId: "form" },
    })
  ).result as { rows: Array<{ values: Record<string, unknown> }>; nextCursor: unknown };
  expect(appSearchOracle.rows).toEqual([]);
  expect(appSearchOracle.nextCursor).toBeNull();

  // groupBy + search for a value only in Secret returns empty groups (no groupBy oracle).
  const appGroupByOracle = (
    await f.host.invoke("owner", {
      ...scope,
      revision: 1,
      revisionSha256: rev1.revisionSha256,
      operationId: id(7),
      input: { groupBy: id(4), search: "top-secret-token", limit: 8 },
      idempotencyKey: "app-groupby-oracle",
      access: { kind: "app", appId: "form" },
    })
  ).result as { groupBy: string; groups: unknown[]; nextGroupCursor: unknown };
  expect(appGroupByOracle.groups).toEqual([]);
  expect(appGroupByOracle.nextGroupCursor).toBeNull();

  // Pagination over pinned searchable fields returns full pages and clean cursors.
  const page1 = (
    await f.host.invoke("owner", {
      ...scope,
      revision: 1,
      revisionSha256: rev1.revisionSha256,
      operationId: id(7),
      input: { search: "public", limit: 1 },
      idempotencyKey: "app-search-page-1",
      access: { kind: "app", appId: "form" },
    })
  ).result as { rows: Array<{ values: Record<string, unknown> }>; nextCursor: unknown };
  expect(page1.rows).toHaveLength(1);
  expect(page1.nextCursor).not.toBeNull();

  // A longer page the host asks for keeps the rev-1 field ceiling, for the app and for a preview.
  const longPage = async (input: JsonValue, app: boolean) =>
    (
      await f.host.invoke("owner", {
        ...scope,
        revision: 1,
        revisionSha256: rev1.revisionSha256,
        operationId: id(7),
        input,
        idempotencyKey: crypto.randomUUID(),
        pageRows: 900,
        ...(app ? { access: { kind: "app" as const, appId: "form" } } : {}),
      })
    ).result as { rows: Array<{ values: Record<string, unknown> }>; nextCursor: unknown };
  for (const app of [true, false]) {
    const long = await longPage({ limit: 1 }, app);
    expect(long.rows).toHaveLength(2);
    for (const row of long.rows) expect(Object.keys(row.values).sort()).toEqual([id(3), id(4)]);
    expect(await longPage({ search: "top-secret-token", limit: 1 }, app)).toMatchObject({
      rows: [],
      nextCursor: null,
    });
    await expect(
      longPage({ sort: { fieldId: id(9), direction: "asc" }, limit: 1 }, app),
    ).rejects.toThrow("Check the fields and try again.");
  }

  await expect(
    f.host.invoke("owner", {
      ...scope,
      revision: 1,
      revisionSha256: rev1.revisionSha256,
      operationId: id(7),
      input: { sort: { fieldId: id(9), direction: "asc" } },
      idempotencyKey: "app-sort-secret",
      access: { kind: "app", appId: "form" },
    }),
  ).rejects.toThrow("Check the fields and try again.");

  await expect(
    f.host.invoke("owner", {
      ...scope,
      revision: 1,
      revisionSha256: rev1.revisionSha256,
      operationId: id(6),
      input: { values: { [id(4)]: "From app", [id(9)]: "injected" } },
      idempotencyKey: "app-write-secret",
      access: { kind: "app", appId: "form" },
    }),
  ).rejects.toThrow("Check the fields and try again.");

  // Collaborator grant pinned at rev 1 stays active and sees only its approved fields.
  const helperRead = (
    await f.host.invoke("helper", {
      ...scope,
      revision: 1,
      revisionSha256: rev1.revisionSha256,
      operationId: id(8),
      input: {},
      idempotencyKey: "helper-read-1",
    })
  ).result as { rows: Array<{ values: Record<string, unknown> }> };
  expect(helperRead.rows[0]!.values).toEqual({
    [id(3)]: expect.any(String),
    [id(4)]: "Public title",
  });

  // Intervening breaking revision followed by reverting back to rev 2 must NOT revive rev 1 access.
  const rev3Def = structuredClone(rev2Def);
  rev3Def.operations[2]!.fieldIds.push(id(9)); // widens helper_read!
  const rev3Source = generateDatasetOperations(rev3Def);
  const rev3 = describeDatasetRevision({
    definition: rev3Def,
    revision: 3,
    schemaSql: rev2Schema,
    operationSource: rev3Source,
  });
  await migrateTo(rev3, rev2Schema, rev3Source, "SELECT 1;");
  const rev4 = describeDatasetRevision({
    definition: rev2Def,
    revision: 4,
    schemaSql: rev2Schema,
    operationSource: rev2Source,
  });
  await migrateTo(rev4, rev2Schema, rev2Source, "SELECT 1;");
  await expect(
    f.host.invoke("helper", {
      ...scope,
      revision: 1,
      revisionSha256: rev1.revisionSha256,
      operationId: id(8),
      input: {},
      idempotencyKey: "helper-after-intervening-break",
    }),
  ).rejects.toThrow("The Collection's rules changed.");
});

it("saves a batch as single saves would, row by row, with the same records, refusals and automations", async () => {
  const run = async (together: boolean) => {
    const f = await linkReadFixture();
    f.host.automationClaims.subscribe(scope, {
      automationId: "watch",
      tableId: id(2),
      kinds: ["added", "changed"],
      fieldIds: null,
      definitionHash: "a".repeat(64),
    });
    const base = {
      ...scope,
      revision: 1,
      revisionSha256: f.revision.revisionSha256,
    };
    const change = async (operationId: string, rows: [string, JsonValue][]) => {
      if (together)
        return (
          await f.host.invokeMany("owner", {
            ...base,
            operationId,
            rows: rows.map(([idempotencyKey, input]) => ({ idempotencyKey, input })),
          })
        ).rows;
      const outcomes = [];
      for (const [idempotencyKey, input] of rows)
        try {
          const { result, revision, replayed } = await f.host.invoke("owner", {
            ...base,
            operationId,
            input,
            idempotencyKey,
          });
          outcomes.push({ kind: "saved" as const, result, revision, replayed });
        } catch (error) {
          const { refusal } = error as { refusal?: { code: string; message: string } };
          if (!refusal) throw error;
          outcomes.push({ kind: "refused" as const, ...refusal });
        }
      return outcomes;
    };
    const made = await change(id(6), [
      ["one", { values: { [id(4)]: "One" } }],
      ["empty", { values: { [id(4)]: null } }],
      ["two", { values: { [id(4)]: "Two" } }],
    ]);
    const ids = made.map((row) =>
      row.kind === "saved" ? (row.result as { id: string }).id : "missing",
    );
    const edited = await change(id(8), [
      ["stale", { id: ids[0]!, expectedVersion: 7, values: { [id(4)]: "Stale" } }],
      ["gone", { id: "missing", expectedVersion: 1, values: { [id(4)]: "Gone" } }],
      ["edit", { id: ids[2]!, expectedVersion: 1, values: { [id(4)]: "Second" } }],
      ["edit-again", { id: ids[2]!, expectedVersion: 2, values: { [id(4)]: "Third" } }],
    ]);
    // Each run makes its own record ids, so compare their positions.
    const plain = (value: unknown) =>
      JSON.parse(
        ids.reduce(
          (json, recordId, index) =>
            recordId === "missing" ? json : json.replaceAll(recordId, `record-${index}`),
          JSON.stringify(value),
        ),
      );
    const claims = f.db
      .prepare(
        "SELECT revision,fact,actor,depth,state FROM dohc_dataset_automation_claims ORDER BY revision",
      )
      .all();
    const list = (await f.invoke("owner", id(9), {}, false)).result as {
      rows: { id: string }[];
    };
    return plain({
      made,
      edited,
      claims,
      rows: list.rows.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id)),
    });
  };
  const [single, batch] = [await run(false), await run(true)];
  expect(batch).toEqual(single);
  expect(batch.made.map((row: { kind: string }) => row.kind)).toEqual([
    "saved",
    "refused",
    "saved",
  ]);
  expect(batch.edited.map((row: { kind: string }) => row.kind)).toEqual([
    "refused",
    "refused",
    "saved",
    "saved",
  ]);
  expect(batch.claims).toHaveLength(4);
});

it("starts an automation for every record of a batch over the claims one change can make", async () => {
  const f = await linkReadFixture();
  f.host.automationClaims.subscribe(scope, {
    automationId: "watch",
    tableId: id(2),
    kinds: ["added"],
    fieldIds: null,
    definitionHash: "a".repeat(64),
  });
  const keys = Array.from({ length: 210 }, (_, index) => `row-${index}`);
  let left = keys;
  while (left.length) {
    const { rows } = await f.host.invokeMany("owner", {
      ...scope,
      revision: 1,
      revisionSha256: f.revision.revisionSha256,
      operationId: id(6),
      rows: left.map((idempotencyKey) => ({
        idempotencyKey,
        input: { values: { [id(4)]: idempotencyKey } },
      })),
    });
    expect(rows[0]!.kind).toBe("saved");
    left = left.filter((_, index) => rows[index]!.kind === "not_run");
  }
  expect(
    f.db
      .prepare("SELECT state,count(*) n FROM dohc_dataset_automation_claims GROUP BY state")
      .all()
      .map((row) => ({ ...row })),
  ).toEqual([{ state: "pending", n: 210 }]);
});

it("runs an action with a checked contract only on input that fits, and saves only a result that fits", async () => {
  const f = await fixture();
  const files = {
    schemaSql,
    operationSource: `globalThis.operations={
      put(ctx,input){ctx.db.execute('INSERT INTO items VALUES(?,?,?)',[ctx.requestId,input.value,'private']);return {accepted:input.value==='odd'?'yes':true};},
      count(ctx,input){return {accepted:input.value==='odd'?'yes':true,count:ctx.db.query('SELECT * FROM items').length};}
    };`,
  };
  const rules = (revision: number, checked?: true) => {
    const action = {
      tableId: id(2),
      kind: "action" as const,
      access: "link" as const,
      fieldIds: [],
      contract: {
        input: { object: { value: "string" as const } },
        output: { object: { accepted: "boolean" as const } },
        ...(checked ? { checked } : {}),
      },
    };
    const operations = [
      { ...action, operationId: id(6), name: "put", label: "Put", readOnly: false },
      { ...action, operationId: id(7), name: "count", label: "Count", readOnly: true },
    ];
    return describeDatasetRevision({
      definition: { ...definition, operations },
      revision,
      ...files,
    });
  };
  const { workspaceId } = scope;
  const { revisionSha256 } = await f.host.activate("owner", {
    workspaceId,
    revision: rules(1),
    ...files,
  });
  const base = { ...scope, revision: 1, revisionSha256 };
  f.host.setBinding("owner", {
    ...scope,
    appId: "form",
    binding: { ...f.binding([id(6), id(7)]), revisionSha256 },
  });
  // The app stays on the rules from before its actions were checked.
  const checked = await f.host.prepareMigration("owner", {
    workspaceId,
    revision: rules(2, true),
    ...files,
    expected: f.host.approvedArtifacts("owner", scope).cursor,
    migrationSql: "SELECT 1;",
  });
  await f.host.approveMigration("owner", { ...scope, ...checked });
  const invoke = (
    context: Context,
    operationId: string,
    input: JsonValue,
    idempotencyKey: string,
  ) =>
    f.host.invoke(context, {
      ...base,
      operationId,
      input,
      idempotencyKey,
      access: { kind: "app", appId: "form" },
    });
  const refusal = (code: string, message: string) => ({ refusal: { code, message } });

  await expect(invoke("owner", id(6), { valeu: "a" }, "typo")).rejects.toMatchObject(
    refusal("invalid_input", 'It has no "valeu". put takes { "value": string; }.'),
  );
  await expect(invoke("friend", id(6), { valeu: "a" }, "typo")).rejects.toMatchObject(
    refusal("invalid_input", "Put can't take that input."),
  );
  for (const [operationId, name] of [
    [id(6), "put"],
    [id(7), "count"],
  ] as const)
    await expect(invoke("owner", operationId, { value: "odd" }, "odd")).rejects.toMatchObject(
      refusal(
        "invalid_result",
        `${name} returned something its contract does not allow. "accepted" must be boolean. It must return { "accepted": boolean; }.`,
      ),
    );
  // A refused call saved nothing, so its key is free for one that fits.
  expect(await invoke("friend", id(6), { value: "a" }, "typo")).toMatchObject({ replayed: false });
  expect(
    await f.host.invokeMany("owner", {
      ...base,
      operationId: id(6),
      rows: [1, "odd", "b"].map((value) => ({ idempotencyKey: `row-${value}`, input: { value } })),
    }),
  ).toMatchObject({
    rows: [
      { kind: "refused", code: "invalid_input" },
      { kind: "refused", code: "invalid_result" },
      { kind: "saved", result: { accepted: true } },
    ],
  });
  expect((await invoke("owner", id(7), { value: "all" }, "count")).result).toEqual({
    accepted: true,
    count: 2,
  });
});

it("runs an action that needs a yes only for a call that carries one, whatever rules an app is bound to", async () => {
  const f = await fixture();
  const files = {
    schemaSql,
    operationSource: `globalThis.operations={
      put(ctx,input){if(!input.value)ctx.refuse('no_value','Send a value.');ctx.db.execute('INSERT INTO items VALUES(?,?,?)',[ctx.requestId,input.value,'private']);return {accepted:true};},
      list(ctx){return ctx.db.query('SELECT value FROM items').map((row)=>row.value);}
    };`,
  };
  const rules = (revision: number, needsApproval?: true) => {
    const action = { tableId: id(2), kind: "action" as const, access: "owner" as const };
    return describeDatasetRevision({
      definition: {
        ...definition,
        operations: [
          {
            ...action,
            operationId: id(6),
            name: "put",
            label: "Put",
            readOnly: false,
            fieldIds: [],
            ...(needsApproval ? { needsApproval } : {}),
          },
          {
            ...action,
            operationId: id(7),
            name: "list",
            label: "List",
            readOnly: true,
            fieldIds: [],
          },
        ],
      },
      revision,
      ...files,
    });
  };
  const { workspaceId } = scope;
  const { revisionSha256 } = await f.host.activate("owner", {
    workspaceId,
    revision: rules(1),
    ...files,
  });
  const base = { ...scope, revision: 1, revisionSha256 };
  f.host.setBinding("owner", {
    ...scope,
    appId: "form",
    binding: { ...f.binding([id(6), id(7)]), revisionSha256 },
  });
  // The app stays on the rules from before the action needed a yes.
  const next = await f.host.prepareMigration("owner", {
    workspaceId,
    revision: rules(2, true),
    ...files,
    expected: f.host.approvedArtifacts("owner", scope).cursor,
    migrationSql: "SELECT 1;",
  });
  await f.host.approveMigration("owner", { ...scope, ...next });
  const put = (value: string, idempotencyKey: string, more: object = {}) =>
    f.host.invoke("owner", {
      ...base,
      operationId: id(6),
      input: { value },
      idempotencyKey,
      ...more,
    });
  const waits = { refusal: { code: "needs_approval" } };

  await expect(put("a", "one")).rejects.toMatchObject(waits);
  await expect(put("a", "one", { access: { kind: "app", appId: "form" } })).rejects.toMatchObject(
    waits,
  );
  // A call the action would refuse says so, and never reaches a person.
  await expect(put("", "bad")).rejects.toMatchObject({ refusal: { code: "no_value" } });
  expect(
    await f.host.invokeMany("owner", {
      ...base,
      operationId: id(6),
      rows: [{ idempotencyKey: "row", input: { value: "b" } }],
    }),
  ).toMatchObject({ rows: [{ kind: "refused", code: "needs_approval" }] });
  const list = () =>
    f.host.invoke("owner", { ...base, operationId: id(7), input: {}, idempotencyKey: "list" });
  expect((await list()).result).toEqual([]);

  expect(await put("a", "one", { approved: true })).toMatchObject({ replayed: false });
  // Sent again, it answers what it saved then, with or without a yes.
  expect(await put("a", "one")).toMatchObject({ replayed: true, result: { accepted: true } });
  expect((await list()).result).toEqual(["a"]);
});

it("takes a batch only from the owner, and refuses a malformed one before any row runs", async () => {
  const f = await fixture();
  await f.activate();
  const send = (
    context: Context,
    rows: { input: unknown; idempotencyKey: string }[],
    operationId = id(6),
    requestBytes?: number,
  ) =>
    f.host.invokeMany(context, {
      ...scope,
      revision: 1,
      revisionSha256: prepared.revision.revisionSha256,
      operationId,
      rows,
      requestBytes,
    });
  const row = (idempotencyKey: string) => ({ input: { value: "x" }, idempotencyKey });
  f.host.setDataGrant("owner", {
    ...scope,
    principalKey: "helper",
    grant: {
      revision: 1,
      revisionSha256: prepared.revision.revisionSha256,
      operationIds: [id(8)],
      discover: true,
    },
  });
  for (const context of ["helper", "friend"] as const)
    await expect(send(context, [row("a")], id(8))).rejects.toThrow("access");
  await expect(send("owner", [])).rejects.toThrow("at least one row");
  await expect(send("owner", [row("a"), row("a")])).rejects.toThrow("its own idempotencyKey");
  await expect(send("owner", [row("a"), row("")])).rejects.toThrow();
  const reversal = { ...row("b"), undoOf: "original" };
  await expect(send("owner", [row("a"), reversal])).rejects.toMatchObject({ code: "invalid" });
  await expect(send("owner", [row("a")], id(7))).rejects.toThrow("changes records");
  await expect(
    send(
      "owner",
      Array.from({ length: 501 }, (_, index) => row(String(index))),
    ),
  ).rejects.toThrow(/500.*501/);
  await expect(send("owner", [row("a")], id(6), 3 * 1024 * 1024)).rejects.toThrow("bytes");
  await expect(
    send("owner", [row("a"), { input: { value: "x".repeat(65 * 1024) }, idempotencyKey: "big" }]),
  ).rejects.toThrow();
  expect(f.db.prepare("SELECT count(*) n FROM dohc_dataset_events").get()!.n).toBe(0);
  expect((await send("owner", [row("a")])).rows).toMatchObject([{ kind: "saved" }]);
});
