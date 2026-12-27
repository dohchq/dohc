import { databaseFolderName, databaseOpLogPath } from "@dohc/workspace-core";
import { lstatSync, mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";
import { readDatabaseSnapshotAtPath } from "./workspaceDatabaseCore";
import type { DatabaseEdit, DatabaseOperationInput } from "./workspaceDatabaseTypes";
import {
  createWorkspaceDatabaseWorkerOwner,
  type WorkspaceDatabaseWorkerOwner,
} from "./workspaceDatabaseWorker";
import { createTestScratch } from "./testTemp";

const owners = new Set<WorkspaceDatabaseWorkerOwner>();
const AUTHOR = { kind: "user", userId: "local" } as const;
const UPDATE: DatabaseEdit = {
  table: "items",
  op: "update",
  pkColumn: "id",
  rowId: 1,
  payload: { value: "changed" },
};

function owner(workerFactory?: (url: URL) => Worker): WorkspaceDatabaseWorkerOwner {
  const created = createWorkspaceDatabaseWorkerOwner(workerFactory);
  owners.add(created);
  return created;
}

afterEach(async () => {
  await Promise.all([...owners].map((created) => created.dispose()));
  owners.clear();
});

function seedDatabase(path: string): void {
  const db = new DatabaseSync(path);
  try {
    db.exec(
      "CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT); INSERT INTO items VALUES (1, 'start');",
    );
  } finally {
    db.close();
  }
}

function operation(operationId: string): DatabaseOperationInput {
  return {
    operationId,
    databasePath: "data.sqlite",
    table: UPDATE.table,
    op: UPDATE.op,
    rowId: String(UPDATE.rowId),
    payload: UPDATE.payload,
    appliedAt: 1_700_000_000_000,
    author: AUTHOR,
  };
}

// The desktop prepares both storage folders before dispatching an edit.
async function editFixture(operationId: string) {
  const root = await createTestScratch("dohc-db-worker-edit-");
  const absolutePath = join(root, "data.sqlite");
  seedDatabase(absolutePath);
  const logPath = join(root, databaseOpLogPath("data.sqlite"));
  mkdirSync(dirname(logPath), { recursive: true });
  const counterFolder = join(
    root,
    ".dohc",
    "local",
    "databases",
    databaseFolderName("data.sqlite"),
  );
  mkdirSync(counterFolder, { recursive: true });
  return {
    absolutePath,
    path: "data.sqlite",
    edit: UPDATE,
    operation: operation(operationId),
    logPath,
    storageIdentity: lstatSync(dirname(logPath), { bigint: true }),
    statePath: join(counterFolder, "state.sqlite"),
  };
}

describe("workspace database worker", () => {
  it("surfaces a crash for the active request and lazily restarts on the next request", async () => {
    const root = await createTestScratch("dohc-db-worker-crash-");
    const databasePath = join(root, "data.sqlite");
    seedDatabase(databasePath);
    const workers: Worker[] = [];
    const databaseWorker = owner((url) => {
      const worker =
        workers.length === 0
          ? new Worker(
              'require("node:worker_threads").parentPort.once("message", () => process.exit(1))',
              { eval: true },
            )
          : new Worker(url);
      workers.push(worker);
      return worker;
    });
    const pending = databaseWorker.readPath({
      absolutePath: databasePath,
      path: "data.sqlite",
    });
    await expect(pending).rejects.toThrow(/worker stopped unexpectedly.*exit code 1/i);
    expect(workers).toHaveLength(1);
    await expect(
      databaseWorker.readPath({
        absolutePath: databasePath,
        path: "data.sqlite",
      }),
    ).resolves.toMatchObject({ path: "data.sqlite" });
    expect(workers).toHaveLength(2);
  });

  it("returns the committed edit when cancellation arrives after dispatch", async () => {
    const input = await editFixture("op-committed");
    const abort = new AbortController();
    const pending = owner().editPath({ ...input, signal: abort.signal });
    abort.abort();

    await expect(pending).resolves.toMatchObject({ version: 1 });
    expect(
      readDatabaseSnapshotAtPath(input.absolutePath, input.path).tables[0]?.rows[0]?.value,
    ).toBe("changed");
    expect(JSON.parse(await readFile(input.logPath, "utf8"))).toMatchObject({
      operationId: "op-committed",
      version: 1,
    });
  });

  it("cancels an active read and a queued edit before it can mutate or log", async () => {
    const input = await editFixture("op-cancelled");
    const databaseWorker = owner();
    const abort = new AbortController();
    const activeRead = databaseWorker.readPath({
      absolutePath: input.absolutePath,
      path: input.path,
      signal: abort.signal,
    });
    const cancelled = databaseWorker.editPath({ ...input, signal: abort.signal });
    abort.abort();

    await expect(cancelled).rejects.toThrow("Database edit was cancelled.");
    await expect(activeRead).rejects.toThrow("Database read was cancelled.");
    expect(
      readDatabaseSnapshotAtPath(input.absolutePath, input.path).tables[0]?.rows[0]?.value,
    ).toBe("start");
    await expect(readFile(input.logPath, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});
