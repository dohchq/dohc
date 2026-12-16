import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { DatasetDefinition, DatasetRevision } from "@dohc/security-contract/dataset";
import { openedLocalState } from "../testing/preparedLocalState";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import { createDatasetFixtureCompiler } from "../testing/datasetFixtureCompiler";
import { unguardedCollections } from "../testing/collectionsHolder";
import {
  createLocalDatasetHost,
  type LocalDatasetHost,
  type LocalDatasetHostOptions,
} from "./localDatasetHost";
import { generateDatasetSources } from "./datasetGenerator";
import { STORE_PATH } from "./localDatasetFolders";
import type { IntakeRecord } from "./localIntakes";

const compile = createDatasetFixtureCompiler();
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const text = (n: number, name: string, required = false) => ({
  fieldId: id(n),
  name,
  sqlColumn: name.toLowerCase(),
  type: "text" as const,
  required,
  unique: false,
});
const definition: DatasetDefinition = {
  formatVersion: 1,
  datasetId: id(1),
  name: "Requests",
  schemaPath: "data/schema.sql",
  operationsPath: "data/operations.js",
  tables: [
    {
      tableId: id(2),
      name: "Requests",
      sqlName: "requests",
      primaryKey: "id",
      fields: [
        { ...text(3, "ID", true), unique: true },
        text(4, "Name", true),
        text(5, "Note"),
        text(6, "Private"),
      ],
    },
  ],
  operations: [
    {
      operationId: id(7),
      name: "submit",
      label: "Submit",
      tableId: id(2),
      kind: "create",
      access: "link",
      readOnly: false,
      fieldIds: [id(4), id(5), id(6)],
    },
    {
      operationId: id(8),
      name: "list",
      label: "List",
      tableId: id(2),
      kind: "read",
      access: "owner",
      readOnly: true,
      fieldIds: [id(3), id(4), id(5), id(6)],
    },
  ],
};

const roots: string[] = [],
  hosts: LocalDatasetHost[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function open(workspaceRoot: string, extra: Partial<LocalDatasetHostOptions> = {}) {
  await openedLocalState({ workspaceId: "w", rootPath: workspaceRoot });
  const host = await createLocalDatasetHost({
    workspaceId: "w",
    workspaceRoot,
    holder: unguardedCollections,
    localPersonId: () => "person-local",
    compile,
    ...extra,
  });
  hosts.push(host);
  return host;
}
async function fixture(extra: Partial<LocalDatasetHostOptions> = {}) {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "dohc-intakes-"));
  roots.push(workspaceRoot);
  const host = await open(workspaceRoot, extra);
  const adapter = sourceCaptureAdapter(
    new Map(Object.entries(generateDatasetSources(definition).files)),
  );
  const prepared = await host.prepare({ descriptorPath: "data/dataset.json", adapter });
  const revision: DatasetRevision = await host.approve({
    preparationId: prepared.preparationId,
    revisionSha256: prepared.revision.revisionSha256,
  });
  const record = (over: Partial<IntakeRecord> = {}): IntakeRecord => ({
    deploymentId: id(50),
    appRoot: "app",
    // A self-hosted server on this computer.
    serverUrl: "http://127.0.0.1:8787",
    relayUrl: "http://localhost:8787/relay",
    userId: "user-1",
    digest: "a".repeat(64),
    listName: "Requests",
    fields: [
      { fieldId: id(4), name: "Name", required: true },
      { fieldId: id(5), name: "Note", required: false },
    ],
    action: "Create record",
    files: ["app/index.html", "app/app.publish.json"],
    local: {
      kind: "dataset",
      datasetId: id(1),
      revision: revision.revision,
      revisionSha256: revision.revisionSha256,
      operationIds: [id(7)],
      createFields: [{ operationId: id(7), fieldIds: [id(4), id(5)] }],
    },
    remote: { revision: 1, revisionSha256: "b".repeat(64), readId: id(60), deleteId: id(61) },
    phase: "starting",
    ...over,
  });
  const rows = async (on = host) =>
    (
      (
        await on.query({
          datasetId: id(1),
          revision: revision.revision,
          revisionSha256: revision.revisionSha256,
          operationId: id(8),
          idempotencyKey: "read",
          input: {},
        })
      ).result as { rows: Array<{ values: Record<string, string | null> }> }
    ).rows.map((row) => row.values);
  return { host, workspaceRoot, record, rows };
}
const deliver = (
  host: LocalDatasetHost,
  rowId: string,
  values: Record<string, string | null>,
  assertCurrent = () => {},
) =>
  host.intakes.deliver({
    deploymentId: id(50),
    rowId,
    values,
    signal: new AbortController().signal,
    assertCurrent,
  });

it("adds each accepted response once as the link, even after a restart", async () => {
  const f = await fixture();
  f.host.intakes.save(f.record());
  f.host.intakes.save(f.record({ registered: true, phase: "live" }));
  expect(f.host.intakes.list()).toEqual([f.record({ registered: true, phase: "live" })]);
  const changed: string[] = [];
  const reopened = async () => {
    await f.host.close();
    hosts.splice(hosts.indexOf(f.host), 1);
    return open(f.workspaceRoot, { onRecordsCommitted: (datasetId) => changed.push(datasetId) });
  };
  await deliver(f.host, "row-1", { [id(4)]: "Ana", [id(5)]: null });
  await deliver(f.host, "row-1", { [id(4)]: "Ana", [id(5)]: null });
  const host = await reopened();
  await deliver(host, "row-1", { [id(4)]: "Ana", [id(5)]: null });
  await deliver(host, "row-2", { [id(4)]: "Ben", [id(5)]: "Late" });
  expect(changed).toEqual([id(1)]);
  expect(await f.rows(host)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ [id(4)]: "Ana", [id(5)]: null, [id(6)]: null }),
      expect.objectContaining({ [id(4)]: "Ben", [id(5)]: "Late" }),
    ]),
  );
  expect((await f.rows(host)).length).toBe(2);
  // The visitor's link reaches only its create, never as the owner.
  const permissions = await host.permissions({ datasetId: id(1) });
  expect(permissions.permissions.map(({ kind, principal }) => [kind, principal])).toEqual([
    ["app", `intake:${id(50)}`],
  ]);
});

it("refuses fields the link does not collect and checks the account inside the commit", async () => {
  const f = await fixture();
  f.host.intakes.save(f.record({ phase: "live" }));
  await expect(deliver(f.host, "row-1", { [id(4)]: "Ana", [id(6)]: "x" })).rejects.toThrow(
    "fields the link does not collect",
  );
  await expect(deliver(f.host, "row-1", { [id(5)]: "No name" })).rejects.toThrow("no Name");
  await deliver(f.host, "row-2", { [id(4)]: "Kept" });
  // Another connection can't take the store's write lock while the commit holds it.
  const probe = new DatabaseSync(join(f.workspaceRoot, STORE_PATH));
  let inCommit = 0;
  try {
    await expect(
      deliver(f.host, "row-3", { [id(4)]: "Switched" }, () => {
        try {
          probe.exec("BEGIN IMMEDIATE; ROLLBACK");
        } catch {
          inCommit++;
          throw new Error("Another account is signed in.");
        }
      }),
    ).rejects.toThrow("Another account");
  } finally {
    probe.close();
  }
  expect(inCommit).toBe(1);
  expect((await f.rows()).map((row) => row[id(4)])).toEqual(["Kept"]);
});

it("keeps a link's server, account and list, and removes only an ended link", async () => {
  const f = await fixture();
  f.host.intakes.save(f.record({ registered: true, phase: "live" }));
  for (const changed of [
    f.record({ registered: true, phase: "live", serverUrl: "https://other.example" }),
    f.record({ registered: true, phase: "starting" }),
    f.record({ phase: "live" }),
  ])
    expect(() => f.host.intakes.save(changed)).toThrow("keeps its server");
  const wider = f.record({ deploymentId: id(51) });
  wider.local = { ...wider.local, operationIds: [id(7), id(8)] };
  expect(() => f.host.intakes.save(wider)).toThrow("invalid");
  for (const serverUrl of [
    "https://t@drive.example",
    "https://drive.example/?token=t",
    "file:///srv",
  ])
    expect(() => f.host.intakes.save(f.record({ deploymentId: id(52), serverUrl }))).toThrow(
      "invalid",
    );
  // Only the operation id the owner approved is trusted. The action is the words they saw.
  const other = f.record({ deploymentId: id(53), action: "Read records" });
  other.local = { ...other.local, operationIds: [id(8)] };
  expect(() => f.host.intakes.save(other)).toThrow(/invalid/i);
  expect(() => f.host.intakes.remove(id(50))).toThrow("End this link");
  f.host.intakes.save(f.record({ registered: true, phase: "draining" }));
  await deliver(f.host, "row-1", { [id(4)]: "Drained" });
  f.host.intakes.remove(id(50));
  expect(f.host.intakes.list()).toEqual([]);
  expect((await f.host.permissions({ datasetId: id(1) })).permissions).toEqual([]);
  await expect(deliver(f.host, "row-2", { [id(4)]: "Late" })).rejects.toThrow("no longer saved");
  expect((await f.rows()).map((row) => row[id(4)])).toEqual(["Drained"]);
});

it("delivers nothing once the home's lists are on a server, but still ends the link", async () => {
  let server: ReturnType<NonNullable<LocalDatasetHostOptions["collectionsServer"]>> = null;
  const f = await fixture({ collectionsServer: () => server });
  f.host.intakes.save(f.record({ phase: "live" }));
  server = {} as NonNullable<typeof server>;
  await expect(deliver(f.host, "row-1", { [id(4)]: "Ana" })).rejects.toThrow("on a server");
  expect(() =>
    f.host.intakes.save(f.record({ phase: "live", publicationId: "publication-1" })),
  ).toThrow("on a server");
  f.host.intakes.save(f.record({ phase: "draining" }));
  expect(f.host.intakes.list()).toEqual([f.record({ phase: "draining" })]);
  server = null;
  expect(await f.rows()).toEqual([]);
});

it("ends a link after its list is archived", async () => {
  const f = await fixture();
  f.host.intakes.save(f.record({ registered: true, phase: "live" }));
  await f.host.archive({ datasetId: id(1) });
  // A new link can't reach an archived list.
  expect(() => f.host.intakes.save(f.record({ deploymentId: id(54) }))).toThrow("archived");
  const ended = f.record({
    registered: true,
    phase: "draining",
    grant: { shareId: "s", grantId: "g" },
  });
  f.host.intakes.save(ended);
  expect(f.host.intakes.list()).toEqual([ended]);
  f.host.intakes.remove(id(50));
  expect(f.host.intakes.list()).toEqual([]);
});
