import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { createDatasetJournal } from "@dohc/app-backend-runtime/journal";
import { prepareDatasetRecoveryExport } from "@dohc/app-backend-runtime/recovery-export";
import { createLocalDatasetTransfers } from "./localDatasetTransfer";
import {
  createRecoveryExportFixture,
  id,
} from "../../../../packages/app-backend-runtime/src/recovery-export.test-helper";

function nestedTransactions(db: DatabaseSync) {
  let depth = 0;
  return <T>(run: () => T): T => {
    if (depth) return run();
    db.exec("BEGIN IMMEDIATE");
    depth++;
    try {
      const result = run();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    } finally {
      depth--;
    }
  };
}

const { fixture, cleanup } = createRecoveryExportFixture(createDatasetJournal, nestedTransactions);
afterEach(cleanup);

it("keeps authority active after bound export failure", async () => {
  const f = await fixture(),
    limits = { maxTotalBytes: 1 };
  const directory = join(f.directory, "exports");
  await mkdir(directory);
  const transfers = createLocalDatasetTransfers({
    ...f,
    workspaceId: f.scope.workspaceId,
    inExportDirectory: (read) => read(directory),
    assertCurrent: f.authorize,
    limits,
    fenced: () => undefined,
    exportRecovery: async () => prepareDatasetRecoveryExport({ ...f, directory, limits }),
  });
  const target = {
    async importRecovery(): Promise<never> {
      throw new Error("Target must not be called");
    },
  };
  await expect(
    transfers.transfer({ datasetId: id(1), targetOrigin: "https://relay.example", target }),
  ).rejects.toThrow("larger than the space reserved");
  expect(transfers.status(id(1))).toBeNull();
  expect(f.journal.head(f.scope, f.authorize).active).toBe(true);
  expect(f.commit().kind).toBe("committed");
});
it("refuses changed record metadata before fencing a prepared archive", async () => {
  const f = await fixture(),
    limits = { maxTotalBytes: 10 * 1024 * 1024 };
  const directory = join(f.directory, "exports");
  await mkdir(directory);
  const transfers = createLocalDatasetTransfers({
    ...f,
    workspaceId: f.scope.workspaceId,
    inExportDirectory: (read) => read(directory),
    assertCurrent: f.authorize,
    limits,
    fenced: () => undefined,
    exportRecovery: async () => {
      const prepared = await prepareDatasetRecoveryExport({ ...f, directory, limits });
      f.commit();
      return prepared;
    },
  });
  await expect(
    transfers.transfer({
      datasetId: id(1),
      targetOrigin: "https://relay.example",
      target: {
        async importRecovery(): Promise<never> {
          throw Error("not reached");
        },
      },
    }),
  ).rejects.toThrow("changed while it was being exported");
  expect(transfers.status(id(1))).toBeNull();
  expect(f.journal.head(f.scope, f.authorize).active).toBe(true);
  expect(await readdir(directory)).toEqual([]);
});
