import { open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createWorkspaceDatabaseAccess,
  defaultDatabaseReader,
  importToDatabase,
  workspaceDatabaseWorker,
} from "./workspaceDatabase";
import { prepareWorkspaceFileRead } from "./workspaceAssets";
import { createTestScratch } from "./testTemp";
import { openedLocalState } from "../testing/preparedLocalState";

vi.mock("node:fs/promises", { spy: true });

const WALLET_SOURCE = {
  path: "imports/wallet.csv",
  body: "id,amount,category\ntxn_001,42,Food\ntxn_002,10,Transport\n",
};
const relativePath = "finance/wallet.sqlite";
const table = "transactions";

describe("importToDatabase", () => {
  it("removes the partial database when the staging write fails", async () => {
    const root = await createTestScratch("dohc-db-write-");
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      vi.spyOn(handle, "writeFile").mockImplementationOnce(async () => {
        await handle.write("partial");
        throw new Error("disk full");
      });
      return handle;
    });

    await expect(importToDatabase(root, WALLET_SOURCE, relativePath, table)).rejects.toThrow(
      "disk full",
    );
    expect(await readdir(join(root, "finance"))).toEqual([]);
  });

  it("refuses to replace an existing database and preserves its edits", async () => {
    const rootPath = await createTestScratch("dohc-db-");
    const workspace = { workspaceId: "workspace-db", rootPath };
    await openedLocalState(workspace);
    const { editWorkspaceDatabaseInWorker } =
      createWorkspaceDatabaseAccess(workspaceDatabaseWorker);
    await importToDatabase(rootPath, WALLET_SOURCE, relativePath, table);
    await editWorkspaceDatabaseInWorker({
      workspace,
      relativePath,
      edit: {
        table,
        op: "update",
        pkColumn: "id",
        rowId: "txn_001",
        payload: { category: "Edited" },
      },
      author: { kind: "user", userId: "local" },
      nowMs: 1_700_000_000_000,
    });
    await expect(importToDatabase(rootPath, WALLET_SOURCE, relativePath, table)).rejects.toThrow(
      /already exists/i,
    );
    const source = await prepareWorkspaceFileRead(rootPath, relativePath);
    const snapshot = await defaultDatabaseReader.readPrepared(relativePath, source);
    const row = snapshot.tables[0]?.rows.find((r) => String(r.id) === "txn_001");
    expect(row?.category).toBe("Edited");
  });
});
