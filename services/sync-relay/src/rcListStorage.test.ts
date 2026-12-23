import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import { fixture, limits, owner } from "./datasetTestFixture";
import { createRelayDatasetHost } from "./datasetHost";
import { workspaceUsageBytes } from "./storage/workspaces";

// Evidence for the release candidate, on this branch only: what an empty list costs in server storage.
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const id = (list: number, n: number) =>
  `00000000-0000-4000-8${String(list).padStart(3, "0")}-${String(n).padStart(12, "0")}`;
const schemaSql = "CREATE TABLE things(id TEXT PRIMARY KEY NOT NULL,name TEXT NOT NULL);";
const operationSource = `globalThis.operations={read(ctx){return ctx.db.query('SELECT * FROM things ORDER BY id');}};`;
function list(n: number) {
  const field = (k: number, name: string, sqlColumn: string, unique: boolean) =>
    ({ fieldId: id(n, k), name, sqlColumn, type: "text", required: true, unique }) as const;
  const definition: DatasetDefinition = {
    formatVersion: 1,
    datasetId: id(n, 1),
    name: `List ${n}`,
    schemaPath: `list${n}/schema.sql`,
    operationsPath: `list${n}/operations.js`,
    tables: [
      {
        tableId: id(n, 2),
        name: "Things",
        sqlName: "things",
        primaryKey: "id",
        fields: [field(3, "ID", "id", true), field(4, "Name", "name", false)],
      },
    ],
    operations: [
      {
        operationId: id(n, 5),
        name: "read",
        label: "Read",
        tableId: id(n, 2),
        kind: "read",
        access: "helper",
        readOnly: true,
        fieldIds: [id(n, 3), id(n, 4)],
      },
    ],
  };
  const revision = describeDatasetRevision({ definition, revision: 1, schemaSql, operationSource });
  // No capacityBytes: the desktop and the phone send none.
  return { workspaceId: "w", datasetId: id(n, 1), revision, schemaSql, operationSource };
}
async function host() {
  const base = fixture();
  const directory = await mkdtemp(join(tmpdir(), "rc-list-storage-"));
  const made = await createRelayDatasetHost({
    storage: base.storage,
    directory,
    blobDirectory: join(directory, "blobs"),
    limits,
    nowMs: () => 10,
    onShutdownError() {},
  });
  cleanups.push(async () => {
    await made.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
  });
  return { storage: base.storage, made };
}

it("charges an empty list for about what it holds", async () => {
  const { storage, made } = await host();
  const before = workspaceUsageBytes(storage, "w");
  await made.activate(owner, list(1));
  expect(workspaceUsageBytes(storage, "w") - before).toBeLessThan(1024 * 1024);
});

it("holds 20 empty lists in one workspace", async () => {
  const { made } = await host();
  let held = 0;
  try {
    for (; held < 20; held += 1) await made.activate(owner, list(held + 1));
  } catch (error) {
    throw new Error(`List ${held + 1} was refused: ${(error as Error).message}`);
  }
  expect(held).toBe(20);
}, 60_000);
