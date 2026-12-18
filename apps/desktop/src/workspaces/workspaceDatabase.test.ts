import { databaseOpLogPath } from "@dohc/workspace-core";
import { link, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { prepareWorkspaceFileRead } from "./workspaceAssets";
import {
  createWorkspaceDatabaseAccess,
  importToDatabase,
  readDatabaseSnapshot,
  readPreparedDatabaseSnapshot,
  createWorkspaceDatabaseWorkerOwner,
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
  it("does not publish imported bytes after the operation is cancelled", async () => {
    const abort = new AbortController();
    const worker = createWorkspaceDatabaseWorkerOwner({
      onRequestStarted: (request) => {
        if (request.kind === "import-data") abort.abort();
      },
    });
    try {
      await expect(
        importToDatabase(root, WALLET_SOURCE, "cancelled.sqlite", "transactions", {
          worker,
          signal: abort.signal,
        }),
      ).rejects.toThrow("Database import was cancelled.");
      await expect(readFile(join(root, "cancelled.sqlite"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await worker.dispose();
    }
  });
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

describe("editing a database", () => {
  it("edits a row in place and records the edit in an inspectable op log", async () => {
    await importToDatabase(root, WALLET_SOURCE, "finance/wallet.sqlite", "transactions");

    const after = await editDatabase(
      "finance/wallet.sqlite",
      {
        table: "transactions",
        op: "update",
        pkColumn: "id",
        rowId: "txn_001",
        payload: { category: "Groceries" },
      },
      1_700_000_000_000,
    );
    expect(after.page.rows.find((row) => String(row.id) === "txn_001")?.category).toBe("Groceries");
    expect(after).toMatchObject({
      path: "finance/wallet.sqlite",
      table: "transactions",
      version: 1,
    });

    // The structured edit is recorded as inspectable JSONL under .dohc — raw
    // bytes are never the sync unit; this op log is.
    const log = await readFile(join(root, databaseOpLogPath("finance/wallet.sqlite")), "utf8");
    const ops = log
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({
      databasePath: "finance/wallet.sqlite",
      table: "transactions",
      op: "update",
      rowId: "txn_001",
      version: 1,
      payload: { category: "Groceries" },
    });
  });
});

describe("prepared local database reads", () => {
  it("refuses a canonical pathname replacement even when it names the same file", async () => {
    await importToDatabase(root, WALLET_SOURCE, "data.sqlite", "transactions");
    const dataPath = join(root, "data.sqlite");
    const projectionPath = join(root, "shared-with-me", "alice", "data.sqlite");
    await mkdir(join(root, "shared-with-me", "alice"), { recursive: true });
    await link(dataPath, projectionPath);
    const prepared = await prepareWorkspaceFileRead(root, "data.sqlite");

    await rm(dataPath);
    await symlink(projectionPath, dataPath);

    await expect(readPreparedDatabaseSnapshot("data.sqlite", prepared)).rejects.toThrow(
      /file changed/i,
    );
  });
});
