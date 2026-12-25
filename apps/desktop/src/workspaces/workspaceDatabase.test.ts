import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  createWorkspaceDatabaseAccess,
  importToDatabase,
  readDatabaseSnapshot,
  workspaceDatabaseWorker,
  type DatabaseEdit,
} from "./workspaceDatabase";
import { createTestScratch } from "./testTemp";
import { openedLocalState } from "../testing/preparedLocalState";

let root: string;
const AUTHOR = { kind: "user", userId: "local" } as const;
const { editWorkspaceDatabaseInWorker } = createWorkspaceDatabaseAccess(workspaceDatabaseWorker);
function editDatabase(
  relativePath: string,
  edit: DatabaseEdit,
  nowMs: number,
  operationId?: string,
) {
  return editWorkspaceDatabaseInWorker({
    workspace: { workspaceId: "workspace-db", rootPath: root },
    relativePath,
    edit,
    author: AUTHOR,
    nowMs,
    operationId,
  });
}
const WALLET_SOURCE = {
  path: "imports/wallet.csv",
  body: "id,amount,category\ntxn_001,42,Food\ntxn_002,10,Transport\n",
};

beforeEach(async () => {
  root = await createTestScratch("dohc-db-");
  await openedLocalState({ workspaceId: "workspace-db", rootPath: root });
  await mkdir(join(root, "imports"), { recursive: true });
  await writeFile(join(root, "imports", "wallet.csv"), WALLET_SOURCE.body);
});

describe("importToDatabase", () => {
  it("refuses to replace an existing database (edits are never silently dropped)", async () => {
    await importToDatabase(root, WALLET_SOURCE, "finance/wallet.sqlite", "transactions");
    await editDatabase(
      "finance/wallet.sqlite",
      {
        table: "transactions",
        op: "update",
        pkColumn: "id",
        rowId: "txn_001",
        payload: { category: "Edited" },
      },
      1_700_000_000_000,
    );
    await expect(
      importToDatabase(root, WALLET_SOURCE, "finance/wallet.sqlite", "transactions"),
    ).rejects.toThrow(/already exists/i);
    const snapshot = await readDatabaseSnapshot(root, "finance/wallet.sqlite");
    const row = snapshot.tables[0]?.rows.find((r) => String(r.id) === "txn_001");
    expect(row?.category).toBe("Edited");
  });
});
