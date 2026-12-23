import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { openedLocalState } from "../testing/preparedLocalState";
import { DatabaseSync } from "node:sqlite";
import { writeFileSync } from "node:fs";
import {
  copyFile,
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  rename,
  writeFile,
  rm,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import type { AppRuntimeLauncher } from "@dohc/app-backend-runtime";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import {
  createLocalDatasetHost,
  type LocalDatasetHost,
  type LocalDatasetHostOptions,
} from "./localDatasetHost";
import { runCsvImport, type CsvImportPlan, type CsvInvokeMany } from "../renderer/datasetCsv";
import { CollectionsRefusalError, recordNewCollectionsHolder } from "./collectionsHolder";
import { writeDatasetRecoveryExport } from "./datasetRecoveryExport";
import { createDatasetFixtureCompiler } from "../testing/datasetFixtureCompiler";
import { unguardedCollections } from "../testing/collectionsHolder";

const compileFixture = createDatasetFixtureCompiler();
const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const definition: DatasetDefinition = {
  formatVersion: 1,
  datasetId: id(1),
  name: "Items",
  schemaPath: "items/schema.sql",
  operationsPath: "items/operations.ts",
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
      operationId: id(5),
      name: "list",
      label: "List items",
      tableId: id(2),
      kind: "read",
      access: "owner",
      readOnly: true,
      fieldIds: [id(3), id(4)],
    },
    {
      operationId: id(6),
      name: "add",
      label: "Add item",
      tableId: id(2),
      kind: "create",
      access: "owner",
      readOnly: false,
      fieldIds: [id(4)],
    },
  ],
};
const schemaSql = "CREATE TABLE items(id TEXT PRIMARY KEY NOT NULL,name TEXT NOT NULL);";
const source = `globalThis.operations={
  list(ctx: any) {return ctx.db.query('SELECT id,name FROM items ORDER BY id');},
  add(ctx: any,input: any) {if(input.fileId)ctx.files.attach(input.fileId);ctx.db.execute('INSERT INTO items VALUES(?,?)',[ctx.requestId,input.name]);return {name:input.name};}
};`;
/** Another list like Items, with its own identity and folder. */
function listDefinition(n: number): DatasetDefinition {
  const remap = (value: string) => id(n * 100 + Number(value.slice(-2)));
  return {
    ...definition,
    datasetId: remap(definition.datasetId),
    name: `List ${n}`,
    schemaPath: `list-${n}/schema.sql`,
    operationsPath: `list-${n}/operations.ts`,
    tables: definition.tables.map((table) => ({
      ...table,
      tableId: remap(table.tableId),
      fields: table.fields.map((field) => ({ ...field, fieldId: remap(field.fieldId) })),
    })),
    operations: definition.operations.map((operation) => ({
      ...operation,
      operationId: remap(operation.operationId),
      tableId: remap(operation.tableId),
      fieldIds: operation.fieldIds.map(remap),
    })),
  };
}
function sources(described = definition, descriptorPath = "items/dataset.json") {
  const files = new Map([
    [descriptorPath, JSON.stringify(described)],
    [described.schemaPath, schemaSql],
    [described.operationsPath, source],
  ]);
  const blobs = new Map<string, Uint8Array>();
  const adapter = new VersionedLiveAdapter(
    {
      close() {},
      async sendRequest(request) {
        const params = request.params as Record<string, unknown>;
        if (request.method === "versionedText.captureSources") {
          const selected = [...(params.paths as string[])].sort().map((path) => {
            const bytes = Buffer.from(files.get(path)!),
              sha256 = digest(bytes);
            blobs.set(sha256, bytes);
            return {
              path,
              objectId: path,
              contentKind: "text",
              sha256,
              byteLength: bytes.byteLength,
              latestMomentId: "m",
            };
          });
          return {
            id: request.id,
            result: {
              workspaceId: "w",
              versionId: "main",
              files: selected,
              totalBytes: selected.reduce((sum, file) => sum + file.byteLength, 0),
              sourceDigest: digest(
                JSON.stringify(["dohc-source-capture-v1", "w", "main", selected]),
              ),
            },
          };
        }
        const bytes = blobs.get(String(params.sha256))!;
        return {
          id: request.id,
          result: {
            bytesBase64: Buffer.from(bytes).toString("base64"),
            byteLength: bytes.byteLength,
          },
        };
      },
    },
    "owner",
    { workspaceId: "w" },
  );
  return { adapter, files };
}
/** Starts real workers and shows each command before it is sent. */
const watchedWorkers =
  (
    seen: (command?: { kind: string; input: { scope: { datasetId: string } } }) => void,
  ): AppRuntimeLauncher =>
  (options) => {
    const child = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", "--max-old-space-size=96", options.entryPath],
      {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        serialization: "advanced",
        windowsHide: true,
      },
    );
    child.on("message", options.onMessage);
    child.on("error", options.onError);
    child.on("close", options.onExit);
    return {
      postMessage(message) {
        seen((message as { command?: Parameters<typeof seen>[0] }).command);
        child.send(message as object);
      },
      kill: () => void child.kill("SIGKILL"),
    };
  };
const roots: string[] = [],
  hosts: LocalDatasetHost[] = [];
async function open(extra: Partial<LocalDatasetHostOptions> = {}) {
  const workspaceRoot =
    extra.workspaceRoot ?? (await mkdtemp(join(tmpdir(), "dohc-local-dataset-test-")));
  if (!extra.workspaceRoot) roots.push(workspaceRoot);
  // Workers and exports live in .dohc/local, which an engine open prepares.
  await openedLocalState({ workspaceId: extra.workspaceId ?? "w", rootPath: workspaceRoot });
  const host = await createLocalDatasetHost({
    workspaceId: "w",
    workspaceRoot,
    capacityBytes: 1024 * 1024,
    localPersonId: () => "person-local",
    compile: compileFixture,
    ...extra,
    holder: extra.holder ?? unguardedCollections,
  });
  hosts.push(host);
  return { host, workspaceRoot };
}
async function activate(
  host: LocalDatasetHost,
  fixture = sources(),
  descriptorPath = "items/dataset.json",
) {
  const prepared = await host.prepare({ descriptorPath, adapter: fixture.adapter });
  const revision = await host.approve({
    preparationId: prepared.preparationId,
    revisionSha256: prepared.revision.revisionSha256,
  });
  return { prepared, revision, fixture };
}
const call = (
  approved: Awaited<ReturnType<typeof activate>>,
  operationId: string,
  idempotencyKey = "read",
  input = {},
) => ({
  datasetId: id(1),
  revision: approved.revision.revision,
  revisionSha256: approved.revision.revisionSha256,
  operationId,
  idempotencyKey,
  input,
});

it("pages local Collection permissions live without disclosing stored grant credentials", async () => {
  const { host, workspaceRoot } = await open(),
    approved = await activate(host);
  const db = new DatabaseSync(join(workspaceRoot, ".dohc", "local", "datasets", "state.sqlite"));
  try {
    const insert = db.prepare("INSERT INTO dohc_dataset_data_grants VALUES(?,?,?,?,?)");
    for (let n = 0; n < 3; n++)
      insert.run(
        "w",
        id(1),
        `recipient-${String(n).padStart(3, "0")}`,
        JSON.stringify({
          revision: approved.revision.revision,
          revisionSha256: approved.revision.revisionSha256,
          operationIds: [id(5)],
          discover: true,
        }),
        "secret-grant-token",
      );
  } finally {
    db.close();
  }
  const first = await host.permissions({ datasetId: id(1), limit: 2 });
  expect(first.permissions).toHaveLength(2);
  expect(first.nextCursor).toBe("data:recipient-001");
  expect(
    (await host.permissions({ datasetId: id(1), after: first.nextCursor!, limit: 100 }))
      .permissions,
  ).toHaveLength(1);
  expect(JSON.stringify(first)).not.toContain("secret-grant-token");
});

it("finishes a restore that dohc quit partway through", async () => {
  const sourceHost = await open(),
    approved = await activate(sourceHost.host);
  await sourceHost.host.invoke(call(approved, id(6), "saved", { name: "Preserved" }));
  const archive = await sourceHost.host.prepareExport(id(1));
  const sourcePath = join(sourceHost.workspaceRoot, "quit.dohc-recovery");
  await writeDatasetRecoveryExport({
    workspaceRoots: [],
    path: sourcePath,
    stream: archive.stream(),
    signal: new AbortController().signal,
    maxBytes: archive.maxBytes,
    authorize() {},
  });
  await archive.dispose();
  await sourceHost.host.close();
  let observer: DatabaseSync | undefined;
  const target = await open({
    assertCurrent() {
      if (observer?.prepare("SELECT 1 FROM dohc_dataset_import_records").get())
        throw Error("dohc quit");
    },
  });
  observer = new DatabaseSync(
    join(target.workspaceRoot, ".dohc", "local", "datasets", "state.sqlite"),
  );
  try {
    const first = await target.host.prepareRecovery({ sourcePath });
    await expect(target.host.claimRecovery({ ...first, oldHostStopped: true })).rejects.toThrow(
      "dohc quit",
    );
    expect(observer.prepare("SELECT phase FROM dohc_dataset_imports").all()).toEqual([
      { phase: "staging" },
    ]);
    observer.close();
    observer = undefined;
    await target.host.close();
    const restarted = await open({ workspaceRoot: target.workspaceRoot });
    const again = await restarted.host.prepareRecovery({ sourcePath });
    expect(again.transferId).not.toBe(first.transferId);
    expect(
      (await restarted.host.claimRecovery({ ...again, oldHostStopped: true })).targetCursor,
    ).toBeDefined();
    expect((await restarted.host.invoke(call(approved, id(5)))).result).toEqual([
      { id: expect.any(String), name: "Preserved" },
    ]);
  } finally {
    observer?.close();
  }
}, 120_000);
afterEach(async () => {
  vi.restoreAllMocks();
  for (const host of hosts.splice(0)) await host.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe("local Collection storage", () => {
  const createList = async (host: LocalDatasetHost, n: number) => {
    const path = `list-${n}/dataset.json`;
    return activate(host, sources(listDefinition(n), path), path);
  };
  const ledger = (workspaceRoot: string) => {
    const db = new DatabaseSync(join(workspaceRoot, ".dohc", "local", "datasets", "state.sqlite"));
    try {
      return {
        budget: Number(db.prepare("SELECT bytes FROM local_dataset_budget").get()!.bytes),
        usage: Number(
          db.prepare("SELECT coalesce(sum(bytes),0) b FROM local_dataset_usage").get()!.b,
        ),
      };
    } finally {
      db.close();
    }
  };

  it("keeps a worker for each of twelve lists read together", async () => {
    const started: string[] = [];
    const launch = watchedWorkers((command) => {
      if (command?.kind === "open") started.push(command.input.scope.datasetId);
    });
    const { host } = await open({ persistentRuntime: { launch } });
    const lists: Awaited<ReturnType<typeof activate>>["revision"][] = [];
    for (let n = 1; n <= 12; n++) lists.push((await createList(host, n)).revision);
    const read = () =>
      Promise.all(
        lists.map(({ definition: { datasetId, operations }, revision, revisionSha256 }) =>
          host.query({
            datasetId,
            revision,
            revisionSha256,
            operationId: operations[0]!.operationId,
            idempotencyKey: "read",
            input: {},
          }),
        ),
      );
    await read();
    await read();
    expect(started.sort()).toEqual(lists.map((list) => list.definition.datasetId).sort());
  }, 120_000);

  it("refuses once the stored bytes reach the limit, naming the limit and what is in use", async () => {
    const { host } = await open({ capacityBytes: undefined, maxStoredBytes: 512 * 1024 });
    let created = 0,
      refusal: unknown;
    for (let n = 1; n <= 50 && refusal === undefined; n++)
      await createList(host, n).then(
        () => created++,
        (error: unknown) => (refusal = error),
      );
    expect(created).toBeGreaterThan(0);
    expect(String(refusal)).toMatch(
      /Collection storage is full: this change needs [1-9]\d* KB, and [1-9]\d* KB of the 512 KB limit is in use\. Delete an unused Collection permanently/,
    );
    expect(host.list({ limit: 100 }).datasets).toHaveLength(created);
  }, 120_000);

  it("gives back the size ceilings that earlier builds counted as used", async () => {
    const first = await open({ capacityBytes: undefined });
    await createList(first.host, 1);
    await createList(first.host, 2);
    await first.host.close();
    const before = ledger(first.workspaceRoot);
    const db = new DatabaseSync(
      join(first.workspaceRoot, ".dohc", "local", "datasets", "state.sqlite"),
    );
    try {
      // What an earlier build left: 128 MB counted for each list.
      const reserved = 128 * 1024 * 1024;
      db.prepare("UPDATE local_dataset_usage SET bytes=bytes+?").run(reserved);
      db.prepare("UPDATE local_dataset_budget SET bytes=bytes+?").run(2 * reserved);
      db.exec("DROP TABLE local_dataset_ledger_version");
    } finally {
      db.close();
    }
    const reopened = await open({ workspaceRoot: first.workspaceRoot, capacityBytes: undefined });
    await createList(reopened.host, 3);
    await reopened.host.close();
    const after = ledger(first.workspaceRoot);
    expect(after.budget).toBe(after.usage);
    expect(after.budget).toBeGreaterThan(before.budget);
    expect(after.budget).toBeLessThan(3 * 256 * 1024);
  }, 120_000);
});

describe("local dataset owner adapter", () => {
  it("permanently deletes records, uploads and workers, refunds storage, and preserves source and saved exports", async () => {
    const first = await open(),
      approved = await activate(first.host);
    const sourcePath = join(first.workspaceRoot, "keep.txt");
    await writeFile(sourcePath, "workspace source");
    const uploaded = await first.host.upload({
      datasetId: id(1),
      revision: 1,
      revisionSha256: approved.revision.revisionSha256,
      idempotencyKey: "delete-file",
      name: "receipt.pdf",
      contentType: "application/pdf",
      bytes: Buffer.from("%PDF-delete"),
    });
    await first.host.action(
      call(approved, id(6), "delete-write", { name: "Saved", fileId: uploaded.file.fileId }),
    );
    const archive = await first.host.prepareExport(id(1)),
      backupPath = join(first.workspaceRoot, "saved.dohc-recovery");
    await writeDatasetRecoveryExport({
      workspaceRoots: [],
      path: backupPath,
      stream: archive.stream(),
      signal: new AbortController().signal,
      maxBytes: archive.maxBytes,
      authorize() {},
    });
    await archive.dispose();
    first.host.archive({ datasetId: id(1) });
    const preview = first.host.deletePreview({ datasetId: id(1) });
    await first.host.deleteDataset({
      datasetId: id(1),
      expected: preview.cursor,
      reviewToken: preview.reviewToken,
      acknowledge: true,
    });
    expect(first.host.list({ includeArchived: true }).datasets).toEqual([]);
    expect(await readFile(sourcePath, "utf8")).toBe("workspace source");
    expect((await readFile(backupPath)).length).toBeGreaterThan(0);
    await expect(first.host.prepareRecovery({ sourcePath: backupPath })).rejects.toThrow("deleted");
    await first.host.close();
    const db = new DatabaseSync(
      join(first.workspaceRoot, ".dohc", "local", "datasets", "state.sqlite"),
    );
    try {
      expect(db.prepare("SELECT bytes FROM local_dataset_budget").get()!.bytes).toBe(0);
      for (const table of [
        "local_dataset_files",
        "local_dataset_usage",
        "dohc_dataset_journals",
        "dohc_dataset_checkpoint_chunks",
      ])
        expect(db.prepare(`SELECT count(*) n FROM ${table}`).get()!.n).toBe(0);
    } finally {
      db.close();
    }
    const restarted = await open({ workspaceRoot: first.workspaceRoot });
    expect(restarted.host.list().datasets).toEqual([]);
    await expect(activate(restarted.host)).rejects.toThrow("deleted");
  });

  it("discards preparation, rejects damaged or foreign backups, and leaves the target absent", async () => {
    const sourceHost = await open();
    await activate(sourceHost.host);
    const archive = await sourceHost.host.prepareExport(id(1));
    const sourcePath = join(sourceHost.workspaceRoot, "backup.dohc-recovery");
    await writeDatasetRecoveryExport({
      workspaceRoots: [],
      path: sourcePath,
      stream: archive.stream(),
      signal: new AbortController().signal,
      maxBytes: archive.maxBytes,
      authorize() {},
    });
    await archive.dispose();
    const target = await open(),
      prepared = await target.host.prepareRecovery({ sourcePath });
    await target.host.discardRecovery(prepared.transferId);
    expect(target.host.list().datasets).toEqual([]);
    expect(
      await readdir(join(target.workspaceRoot, ".dohc", "local", "datasets", "exports")),
    ).toEqual([]);
    await expect(target.host.claimRecovery({ ...prepared, oldHostStopped: true })).rejects.toThrow(
      /not installed/,
    );
    const foreign = await open({ workspaceId: "other" });
    await expect(foreign.host.prepareRecovery({ sourcePath })).rejects.toThrow(/another workspace/);
    const bytes = await readFile(sourcePath);
    await writeFile(sourcePath, bytes.subarray(0, bytes.length - 5));
    await expect(target.host.prepareRecovery({ sourcePath })).rejects.toThrow(/truncated/);
    expect(target.host.list().datasets).toEqual([]);
    expect(
      await readdir(join(target.workspaceRoot, ".dohc", "local", "datasets", "exports")),
    ).toEqual([]);
  });

  it("creates without an app or account, executes reviewed bytes, and preserves records and retries across restart", async () => {
    const { host, workspaceRoot } = await open(),
      fixture = sources();
    const prepared = await host.prepare({
      descriptorPath: "items/dataset.json",
      adapter: fixture.adapter,
    });
    expect(host.list().datasets).toEqual([]);
    fixture.files.set(definition.operationsPath, "throw new Error('unapproved edit');");
    const revision = await host.approve({
      preparationId: prepared.preparationId,
      revisionSha256: prepared.revision.revisionSha256,
    });
    const approved = { prepared, revision, fixture };
    expect(host.describe(id(1))).toMatchObject({ name: "Items", revision: 1 });
    expect(host.approvedArtifacts(id(1)).operationSource).toBe(source);
    const input = call(approved, id(6), "add-one", { name: "Camera" });
    const added = await host.action(input);
    expect(added.result).toEqual({ name: "Camera" });
    await host.close();
    const restarted = (await open({ workspaceRoot })).host;
    expect(await restarted.action(input)).toEqual({ ...added, replayed: true });
    expect((await restarted.query(call(approved, id(5)))).result).toEqual([
      { id: expect.any(String), name: "Camera" },
    ]);
    await expect(restarted.action({ ...input, input: { name: "Other" } })).rejects.toThrow(
      /retry|payload/i,
    );
    expect(await readdir(workspaceRoot)).toEqual([".dohc"]);
    await restarted.close();
    expect(
      (await readdir(join(workspaceRoot, ".dohc", "local", "datasets", "workers"))).sort(),
    ).toEqual([".dohc-worker-lock.sqlite", ".dohc-worker-session.json"]);
  });

  it("resuming a CSV import from the report saved before it replays saved rows instead of duplicating them", async () => {
    const { host, workspaceRoot } = await open(),
      approved = await activate(host);
    const names = ["Alice", "Bob", "Charlie"];
    const report: CsvImportPlan = {
      formatVersion: 1,
      scope: {
        workspaceId: "w",
        datasetId: id(1),
        revision: approved.revision.revision,
        revisionSha256: approved.revision.revisionSha256,
        operationId: id(6),
      },
      rows: names.map((name, n) => ({
        row: n + 2,
        values: { name },
        errors: [],
        idempotencyKey: `csv-row-${n}`,
        outcome: "pending",
      })),
    };
    const replays: boolean[] = [];
    const through =
      (target: LocalDatasetHost): CsvInvokeMany =>
      async ({ workspaceId: _, rows, ...request }) => {
        // This fixture's action takes the row values directly; Collection actions read them from `values`.
        const response = await target.invokeMany({
          ...request,
          rows: rows.map(({ input, idempotencyKey }) => ({
            input: (input as { values: { name: string } }).values,
            idempotencyKey,
          })),
        });
        for (const row of response.rows) if (row.kind === "saved") replays.push(row.replayed);
        return response.rows;
      };
    const first = await runCsvImport(report, through(host), new AbortController().signal);
    expect(first.rows.map((row) => row.outcome)).toEqual(["accepted", "accepted", "accepted"]);
    await host.close();
    const restarted = (await open({ workspaceRoot })).host;
    // The report on disk still lists every row as pending, as it did before the import.
    const resumed = await runCsvImport(report, through(restarted), new AbortController().signal);
    expect(resumed.rows.map((row) => row.outcome)).toEqual(["accepted", "accepted", "accepted"]);
    expect(replays).toEqual([false, false, false, true, true, true]);
    const records = (await restarted.query(call(approved, id(5)))).result as Array<{
      name: string;
    }>;
    expect(records.map((record) => record.name)).toEqual(names);
    await restarted.close();
  });

  it("writes as an automation only through a context the host made, names it, and wakes the executor", async () => {
    const wakes: boolean[] = [];
    const { host } = await open({
        onAutomationClaims: (failed) => {
          wakes.push(failed);
        },
      }),
      approved = await activate(host);
    const [own, other] = ["collection:items#welcome", "collection:items#tally"];
    for (const automationId of [own, other])
      host.automations.subscribe(id(1), {
        automationId,
        tableId: id(2),
        kinds: ["added"],
        fieldIds: null,
        definitionHash: digest(automationId),
      });
    expect(host.automations.datasets()).toEqual({
      definitions: [approved.revision.definition],
      failures: [],
    });
    const context = host.automations.context({
      automationId: own,
      claimId: "claim",
      depth: 1,
      person: null,
    });
    const step = call(approved, id(6), "step", { name: "Pens" });
    expect(await host.automations.invoke(context, step)).toMatchObject({ replayed: false });
    expect(wakes).toEqual([false]);
    const claimed = host.automations.next();
    expect(claimed).toMatchObject({
      automationId: other,
      depth: 1,
      actor: { kind: "automation", automationId: own, depth: 1 },
    });
    // A claim is found by its id, but only under its own automation.
    expect(host.automations.claim(other, claimed!.claimId)).toMatchObject({
      claimId: claimed!.claimId,
      state: "running",
    });
    expect(host.automations.claim(own, claimed!.claimId)).toBeNull();
    expect(host.automations.next()).toBeNull();
    const principal = digest(JSON.stringify(["dohc-dataset-automation-v1", "w", own]));
    expect(host.history({ datasetId: id(1) }).entries).toEqual([
      expect.objectContaining({
        automation: { automationId: own, depth: 1 },
        callerReference: digest(JSON.stringify([principal, { kind: "data" }])),
      }),
    ]);
    expect(await host.automations.invoke(context, step)).toMatchObject({ replayed: true });
    expect(await host.action(step)).toMatchObject({ replayed: false });
    await expect(
      host.automations.invoke(
        { automationId: own, claimId: "claim", depth: 1, person: null },
        { ...step, idempotencyKey: "forged" },
      ),
    ).rejects.toThrow(/not permitted/);
    await expect(
      host.automations.invoke(
        host.automations.context({ automationId: own, claimId: "claim", depth: 5, person: null }),
        { ...step, idempotencyKey: "deep" },
      ),
    ).rejects.toThrow("You do not have access to this Collection.");
    expect(host.history({ datasetId: id(1) }).entries).toHaveLength(2);
    await host.automations.invoke(
      host.automations.context({ automationId: own, claimId: "claim", depth: 4, person: null }),
      { ...step, idempotencyKey: "stop" },
    );
    expect(wakes).toEqual([false, false, true]);
    expect(host.automations.failures()).toEqual([
      expect.objectContaining({ automationId: other, neverStarted: true, chainStopped: true }),
    ]);
  });

  it("requires exact approval and revision, and separates queries from actions", async () => {
    const { host } = await open(),
      fixture = sources();
    const prepared = await host.prepare({
      descriptorPath: "items/dataset.json",
      adapter: fixture.adapter,
    });
    await expect(
      host.approve({ preparationId: prepared.preparationId, revisionSha256: "0".repeat(64) }),
    ).rejects.toThrow(/expired or changed/);
    prepared.revision.definition.name = "Tampered";
    const revision = await host.approve({
      preparationId: prepared.preparationId,
      revisionSha256: prepared.revision.revisionSha256,
    });
    expect(revision.definition.name).toBe("Items");
    const approved = { prepared, revision, fixture };
    await expect(host.query(call(approved, id(6)))).rejects.toThrow(/approved Collection action/);
    await expect(host.action(call(approved, id(5)))).rejects.toThrow(/approved Collection action/);
    await expect(
      host.invoke({ ...call(approved, id(6)), revisionSha256: "0".repeat(64) }),
    ).rejects.toThrow(/Its owner must approve this access again/);
    await expect(host.invoke({ ...call(approved, id(6)), revision: 2 })).rejects.toThrow(
      /Its owner must approve this access again/,
    );
    await expect(
      host.invoke({ ...call(approved, id(6)), operationId: "SELECT * FROM items" }),
    ).rejects.toThrow(/access/);
    expect((await host.query(call(approved, id(5)))).result).toEqual([]);
  });

  it("does not attach a file when the authoritative data commit rolls back", async () => {
    let fail = true;
    const { host } = await open({
      resources: () => ({
        operationResources: () => ({
          accountAndAttach: () => {
            if (fail) throw new Error("quota refused");
          },
        }),
      }),
    });
    const approved = await activate(host);
    const upload = {
      datasetId: id(1),
      revision: 1,
      revisionSha256: approved.revision.revisionSha256,
      idempotencyKey: "upload",
      name: "receipt.pdf",
      contentType: "application/pdf",
      bytes: Buffer.from("%PDF-synthetic"),
    };
    const staged = await host.upload(upload);
    await expect(
      host.action(
        call(approved, id(6), "add-file", { name: "No commit", fileId: staged.file.fileId }),
      ),
    ).rejects.toThrow("quota refused");
    expect((await host.query(call(approved, id(5)))).result).toEqual([]);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 86_400_001);
    await expect(host.file({ ...upload, fileId: staged.file.fileId })).rejects.toThrow(
      /unavailable/,
    );
    fail = false;
    const fresh = await host.upload(upload);
    expect(fresh.file.fileId).not.toBe(staged.file.fileId);
    expect(
      (
        await host.action(
          call(approved, id(6), "add-file", { name: "Accepted", fileId: fresh.file.fileId }),
        )
      ).result,
    ).toEqual({ name: "Accepted" });
  });

  it("validates upload bytes, scope, abort and quota before retaining an upload key", async () => {
    const { host } = await open({ maxStoredBytes: 2 * 1024 * 1024 }),
      approved = await activate(host);
    const input = {
      datasetId: id(1),
      revision: 1,
      revisionSha256: approved.revision.revisionSha256,
      idempotencyKey: "upload",
      name: "receipt.pdf",
      contentType: "application/pdf",
      bytes: Buffer.from("%PDF-synthetic"),
    };
    await expect(
      host.upload({ ...input, bytes: Buffer.from("wrong signature") }),
    ).rejects.toThrow();
    await expect(
      host.upload({ ...input, bytes: Buffer.alloc(100 * 1024 * 1024 + 1) }),
    ).rejects.toThrow("exceeded its limit of 104857600 bytes. It used 104857601 bytes.");
    // Larger than the whole limit, so storage refuses it whatever else is stored.
    const huge = Buffer.alloc(2 * 1024 * 1024, 32);
    huge.write("%PDF-");
    await expect(host.upload({ ...input, bytes: huge })).rejects.toThrow(/storage is full/);
    await expect(host.upload({ ...input, datasetId: id(10) })).rejects.toThrow(/access/);
    await expect(host.upload({ ...input, revisionSha256: "0".repeat(64) })).rejects.toThrow(
      /Its owner must approve this access again/,
    );
    const abort = new AbortController();
    abort.abort();
    await expect(host.upload({ ...input, signal: abort.signal })).rejects.toThrow();
    expect((await host.upload(input)).replayed).toBe(false);
  });

  it("rejects source paths before capture and refuses a different workspace identity", async () => {
    const { host, workspaceRoot } = await open(),
      fixture = sources();
    const capture = vi.spyOn(fixture.adapter, "captureSourceMetadata");
    for (const descriptorPath of [
      "../items/dataset.json",
      ".dohc/dataset.json",
      ".DOHC/dataset.json",
    ]) {
      await expect(host.prepare({ descriptorPath, adapter: fixture.adapter })).rejects.toThrow();
    }
    expect(capture).not.toHaveBeenCalled();
    fixture.files.set(
      "items/dataset.json",
      JSON.stringify({ ...definition, operationsPath: ".dohc/operations.ts" }),
    );
    await expect(
      host.prepare({ descriptorPath: "items/dataset.json", adapter: fixture.adapter }),
    ).rejects.toThrow();
    expect(capture).toHaveBeenCalledTimes(1);
    await host.close();
    await expect(open({ workspaceRoot, workspaceId: "other" })).rejects.toThrow(
      /another workspace/,
    );
  });

  it("rejects a linked private directory before opening storage", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "dohc-local-dataset-test-"));
    roots.push(workspaceRoot);
    const target = await mkdtemp(join(tmpdir(), "dohc-local-dataset-test-"));
    roots.push(target);
    await mkdir(join(workspaceRoot, ".dohc", "local"), { recursive: true });
    await symlink(
      target,
      join(workspaceRoot, ".dohc", "local", "datasets"),
      process.platform === "win32" ? "junction" : "dir",
    );
    await expect(open({ workspaceRoot })).rejects.toThrow(
      "dohc could not open this workspace's Collections. A link is at .dohc/local/datasets, which must be a real folder.",
    );
    expect(await readdir(target)).toEqual([]);
  });
});

it("rejects History heads when the workspace changes during a worker read", async () => {
  let current = true;
  const { host } = await open({
    assertCurrent() {
      if (!current) throw new Error("Workspace changed");
    },
  });
  await activate(host);
  const pending = host.historyHeads();
  current = false;
  try {
    await expect(pending).rejects.toThrow("Workspace changed");
  } finally {
    current = true;
  }
});

it("leaves file bytes alone when a second dohc opens Collections another one still runs", async () => {
  const { workspaceRoot } = await open();
  // The first dohc's upload is between its temp file and its commit.
  const inFlight = join(workspaceRoot, ".dohc", "local", "datasets", "blobs", "tmp", "upload.part");
  await mkdir(join(inFlight, ".."), { recursive: true });
  await writeFile(inFlight, "partial");
  await open({ workspaceRoot }).catch(() => undefined);
  expect(await readFile(inFlight, "utf8")).toBe("partial");
});

it("reads a Collection while another connection holds the write lock, and checks the workspace first", async () => {
  let current = true;
  const { host, workspaceRoot } = await open({
    assertCurrent() {
      if (!current) throw new Error("Workspace changed");
    },
  });
  await activate(host);
  const writer = new DatabaseSync(
    join(workspaceRoot, ".dohc", "local", "datasets", "state.sqlite"),
  );
  try {
    writer.exec("BEGIN IMMEDIATE");
    expect(host.approvedArtifacts(id(1)).operationSource).toBe(source);
    current = false;
    expect(() => host.approvedArtifacts(id(1))).toThrow("Workspace changed");
  } finally {
    current = true;
    writer.exec("ROLLBACK");
    writer.close();
  }
});

describe("the computer that keeps a workspace's Collections", () => {
  const here = { installId: "install-here", label: "Studio" };
  const guarded = { here: () => here, required: () => true };
  const recordFile = (root: string) => join(root, ".dohc", "collections.json");
  const readRecord = async (root: string) =>
    JSON.parse(await readFile(recordFile(root), "utf8")) as {
      installId: string;
      storeId: string | null;
    };
  const storeIdIn = (root: string) => {
    const db = new DatabaseSync(join(root, ".dohc", "local", "datasets", "state.sqlite"), {
      readOnly: true,
    });
    try {
      return db.prepare("SELECT store_id FROM local_dataset_store").get()?.store_id ?? null;
    } catch {
      return "no table";
    } finally {
      db.close();
    }
  };
  const datasetFiles = async (root: string) =>
    (await readdir(join(root, ".dohc", "local", "datasets")).catch(() => null))?.filter((name) =>
      name.startsWith("state.sqlite"),
    ) ?? null;
  async function storeWithoutRecord() {
    const first = await open();
    const approved = await activate(first.host);
    await first.host.action(call(approved, id(6), "add", { name: "Camera" }));
    await first.host.close();
    hosts.splice(hosts.indexOf(first.host), 1);
    return { root: first.workspaceRoot, approved };
  }
  async function refusedOpen(root: string, extra: Partial<LocalDatasetHostOptions> = {}) {
    const error = await open({ workspaceRoot: root, holder: guarded, ...extra }).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(CollectionsRefusalError);
    return error as CollectionsRefusalError;
  }

  describe.each(["before a chunk", "while a chunk's row runs", "while a chunk is saved"])(
    "an import that loses this computer's right to save %s",
    (moment) => {
      it.each(["another computer keeps the Collections", "access ends"])(
        "saves none of the chunk when %s, and resuming saves each row once",
        async (loss) => {
          const root = await mkdtemp(join(tmpdir(), "dohc-local-dataset-test-"));
          roots.push(root);
          await mkdir(join(root, ".dohc"), { recursive: true });
          await recordNewCollectionsHolder(root, "w", here);
          let kept = "",
            access = true,
            armed = false,
            ran = 0,
            accounted = 0;
          const lose = (now: string) => {
            if (!armed || now !== moment) return;
            if (loss === "access ends") access = false;
            else
              writeFileSync(
                recordFile(root),
                JSON.stringify({
                  ...JSON.parse(kept),
                  installId: "install-there",
                  label: "Laptop",
                }),
              );
          };
          const options: Partial<LocalDatasetHostOptions> = {
            workspaceRoot: root,
            holder: guarded,
            assertCurrent() {
              if (!access) throw new Error("Workspace changed");
            },
            persistentRuntime: {
              launch: watchedWorkers((command) => {
                if (armed && command?.kind === "prepare" && ++ran === 2)
                  lose("while a chunk's row runs");
              }),
            },
            resources: () => ({
              operationResources: () => ({
                accountAndAttach() {
                  if (armed && ++accounted === 3) lose("while a chunk is saved");
                },
              }),
            }),
          };
          const first = await open(options),
            approved = await activate(first.host);
          kept = await readFile(recordFile(root), "utf8");
          const names = ["Alice", "Bob", "Charlie"];
          const plan: CsvImportPlan = {
            formatVersion: 1,
            scope: {
              workspaceId: "w",
              datasetId: id(1),
              revision: approved.revision.revision,
              revisionSha256: approved.revision.revisionSha256,
              operationId: id(6),
            },
            rows: names.map((name, n) => ({
              row: n + 2,
              values: { name },
              errors: [],
              idempotencyKey: `csv-row-${n}`,
              outcome: "pending",
            })),
          };
          const replays: boolean[] = [];
          const importInto = (host: LocalDatasetHost, report: CsvImportPlan) =>
            runCsvImport(
              report,
              async ({ workspaceId: _, rows, ...request }) => {
                const response = await host.invokeMany({
                  ...request,
                  rows: rows.map(({ input, idempotencyKey }) => ({
                    input: (input as { values: { name: string } }).values,
                    idempotencyKey,
                  })),
                });
                for (const row of response.rows)
                  if (row.kind === "saved") replays.push(row.replayed);
                return response.rows;
              },
              new AbortController().signal,
            );
          const saved = () => {
            const db = new DatabaseSync(join(root, ".dohc", "local", "datasets", "state.sqlite"), {
              readOnly: true,
            });
            try {
              return ["events", "receipts"].map(
                (table) => db.prepare(`SELECT count(*) n FROM dohc_dataset_${table}`).get()!.n,
              );
            } finally {
              db.close();
            }
          };
          armed = true;
          lose("before a chunk");
          const stopped = await importInto(first.host, plan);
          expect(stopped.rows.map((row) => row.outcome)).toEqual(names.map(() => "uncertain"));
          expect(stopped.rows[0]!.message).toMatch(
            loss === "access ends" ? "Workspace changed" : /Laptop/,
          );
          expect([ran, accounted]).toEqual(
            moment === "before a chunk" ? [0, 0] : [3, moment === "while a chunk is saved" ? 3 : 0],
          );
          expect(saved()).toEqual([0, 0]);
          armed = false;
          access = true;
          await writeFile(recordFile(root), kept);
          await first.host.close();
          hosts.splice(hosts.indexOf(first.host), 1);
          const { host } = await open(options);
          for (const report of [stopped, plan])
            expect((await importInto(host, report)).rows.map((row) => row.outcome)).toEqual(
              names.map(() => "accepted"),
            );
          expect(replays).toEqual([false, false, false, true, true, true]);
          expect(saved()).toEqual([3, 3]);
          expect(
            ((await host.query(call(approved, id(5)))).result as { name: string }[])
              .map((row) => row.name)
              .sort(),
          ).toEqual(names);
        },
      );
    },
  );

  describe("a store still in .dohc/datasets, which iCloud Drive syncs", () => {
    const oldFolder = (root: string) => join(root, ".dohc", "datasets");
    const oldFiles = async (root: string) =>
      (await readdir(oldFolder(root)).catch(() => null))?.filter((name) =>
        name.startsWith("state.sqlite"),
      ) ?? null;
    const localStore = (root: string) => join(root, ".dohc", "local", "datasets", "state.sqlite");
    function systemTrash() {
      const trash = {
        items: [] as string[],
        refuses: false,
        trashItem: vi.fn(async (path: string) => {
          if (trash.refuses) throw new Error("The trash is unavailable.");
          const folder = await mkdtemp(join(tmpdir(), "dohc-trash-test-"));
          roots.push(folder);
          await rename(path, join(folder, basename(path)));
          trash.items.push(basename(path));
        }),
      };
      return trash;
    }
    // A workspace from before .dohc/local, whose record names this computer's
    // store. Copied while the host was open, as a synced folder holds it, so
    // its -wal holds commits its database file does not.
    async function storeInOldPlace(depth = 0) {
      let root = await mkdtemp(join(tmpdir(), "dohc-local-dataset-test-"));
      roots.push(root);
      while (root.length < depth) root = join(root, "a nested folder");
      await mkdir(join(root, ".dohc"), { recursive: true });
      await recordNewCollectionsHolder(root, "w", here);
      const first = await open({ workspaceRoot: root, holder: guarded });
      const approved = await activate(first.host);
      await first.host.action(call(approved, id(6), "add", { name: "Camera" }));
      await mkdir(oldFolder(root));
      for (const file of ["state.sqlite", "state.sqlite-wal"])
        await copyFile(
          `${localStore(root)}${file.slice("state.sqlite".length)}`,
          join(oldFolder(root), file),
        );
      await first.host.close();
      hosts.splice(hosts.indexOf(first.host), 1);
      await rm(localStore(root));
      const alone = join(await mkdtemp(join(tmpdir(), "dohc-local-dataset-test-")), "state.sqlite");
      roots.push(join(alone, ".."));
      await copyFile(join(oldFolder(root), "state.sqlite"), alone);
      const db = new DatabaseSync(alone);
      try {
        expect(
          db.prepare("SELECT 1 FROM sqlite_master WHERE name='local_dataset_identity'").get(),
        ).toBeUndefined();
      } finally {
        db.close();
      }
      return { root, approved, storeId: (await readRecord(root)).storeId };
    }
    const names = async (host: LocalDatasetHost, approved: Awaited<ReturnType<typeof activate>>) =>
      ((await host.query(call(approved, id(5)))).result as Array<{ name: string }>)
        .map((row) => row.name)
        .sort();

    it("copies the store the record names into .dohc/local, with its -wal, then puts the old files in the trash", async () => {
      const { root, approved, storeId } = await storeInOldPlace();
      const trash = systemTrash();
      const { host } = await open({
        workspaceRoot: root,
        holder: guarded,
        trashItem: trash.trashItem,
      });
      expect(await names(host, approved)).toEqual(["Camera"]);
      expect(storeIdIn(root)).toBe(storeId);
      expect(trash.items[0]).toBe("state.sqlite");
      expect(await oldFiles(root)).toEqual([]);
      expect((await datasetFiles(root))!.filter((name) => name.includes("moving"))).toEqual([]);
      await host.action(call(approved, id(6), "after-move", { name: "Lens" }));
      expect(await names(host, approved)).toEqual(["Camera", "Lens"]);
    });

    it("copies the store from a folder nested past 260 characters", async () => {
      // SQLite on Windows refuses a plain path of 252 or more characters.
      const { root, approved } = await storeInOldPlace(300);
      const { host } = await open({
        workspaceRoot: root,
        holder: guarded,
        trashItem: systemTrash().trashItem,
      });
      await host.action(call(approved, id(6), "after-move", { name: "Lens" }));
      expect(await names(host, approved)).toEqual(["Camera", "Lens"]);
      expect(await oldFiles(root)).toEqual([]);
      expect((await host.historyHeads()).sourceIds).toContain(id(1));
    });

    it("opens the moved store when the old one is still there with its id, and trashes the old one, whenever dohc stopped after the rename", async () => {
      const { root, approved } = await storeInOldPlace();
      const saved = await mkdtemp(join(tmpdir(), "dohc-local-dataset-test-"));
      roots.push(saved);
      for (const file of (await oldFiles(root)) ?? [])
        await copyFile(join(oldFolder(root), file), join(saved, file));
      const trash = systemTrash();
      const moved = await open({
        workspaceRoot: root,
        holder: guarded,
        trashItem: trash.trashItem,
      });
      await moved.host.action(call(approved, id(6), "after-move", { name: "Lens" }));
      await moved.host.close();
      hosts.splice(hosts.indexOf(moved.host), 1);
      for (const file of await readdir(saved))
        await copyFile(join(saved, file), join(oldFolder(root), file));
      const { host } = await open({
        workspaceRoot: root,
        holder: guarded,
        trashItem: trash.trashItem,
      });
      expect(await names(host, approved)).toEqual(["Camera", "Lens"]);
      expect(await oldFiles(root)).toEqual([]);
      expect(trash.items.filter((name) => name === "state.sqlite")).toHaveLength(2);
    });

    it("refuses, touching nothing, when the store in .dohc/local has another id", async () => {
      const { root } = await storeInOldPlace();
      const other = await storeWithoutRecord();
      await copyFile(localStore(other.root), localStore(root));
      const read = async () =>
        Promise.all([
          readFile(localStore(root)),
          ...(await oldFiles(root))!.map((file) => readFile(join(oldFolder(root), file))),
        ]);
      const before = await read();
      const trash = systemTrash();
      expect((await refusedOpen(root, { trashItem: trash.trashItem })).refusal).toEqual({
        kind: "replaced",
        path: ".dohc/local/datasets/state.sqlite",
      });
      expect(await read()).toEqual(before);
      expect(await oldFiles(root)).toEqual(["state.sqlite", "state.sqlite-wal"]);
      expect(trash.trashItem).not.toHaveBeenCalled();
    });

    it("indexes attachment sha256 lookups on both local_dataset_files and local_dataset_recovery_files", async () => {
      const { host, workspaceRoot } = await open();
      await host.close();
      hosts.splice(hosts.indexOf(host), 1);
      const db = new DatabaseSync(localStore(workspaceRoot));
      try {
        const plan = db
          .prepare(
            `EXPLAIN QUERY PLAN SELECT 1 FROM local_dataset_files WHERE workspace_id=? AND json_extract(metadata,'$.sha256')=?
            UNION ALL SELECT 1 FROM local_dataset_recovery_files WHERE workspace_id=? AND json_extract(metadata,'$.sha256')=? LIMIT 1`,
          )
          .all("w", "a".repeat(64), "w", "a".repeat(64))
          .map((row) => String(row.detail));
        expect(plan.some((line) => line.includes("local_dataset_files_sha256"))).toBe(true);
        expect(plan.some((line) => line.includes("local_dataset_recovery_files_sha256"))).toBe(
          true,
        );
      } finally {
        db.close();
      }
    });
  });
});
