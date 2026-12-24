import { databaseFolderName, databaseOpLogPath } from "@dohc/workspace-core";
import { lstatSync, mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";
import { readDatabaseSnapshotAtPath } from "./workspaceDatabaseCore";
import type { DatabaseEdit, DatabaseOperationInput } from "./workspaceDatabaseTypes";
import {
  createWorkspaceDatabaseWorkerOwner,
  type WorkspaceDatabaseWorkerOwner,
} from "./workspaceDatabaseWorker";
import { createTestScratch } from "./testTemp";

interface SeedDatabase {
  exec(sql: string): void;
  close(): void;
}

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (path: string) => SeedDatabase;
};

const owners = new Set<WorkspaceDatabaseWorkerOwner>();
const AUTHOR = { kind: "user", userId: "local" } as const;
const UPDATE: DatabaseEdit = {
  table: "items",
  op: "update",
  pkColumn: "id",
  rowId: 1,
  payload: { value: "changed" },
};

function owner(
  options: Parameters<typeof createWorkspaceDatabaseWorkerOwner>[0] = {},
): WorkspaceDatabaseWorkerOwner {
  const created = createWorkspaceDatabaseWorkerOwner(options);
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
    payload: UPDATE.payload ?? {},
    appliedAt: 1_700_000_000_000,
    author: AUTHOR,
  };
}

// The desktop prepares both storage folders before dispatching an edit.
function editPaths(root: string) {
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
    const started = Promise.withResolvers<void>();
    const databaseWorker = owner({
      workerFactory(url) {
        // The crash fixture starts the request but cannot finish before termination.
        const worker =
          workers.length === 0
            ? new Worker(
                `
              const { parentPort } = require("node:worker_threads");
              parentPort.on("message", ({ id }) => {
                parentPort.postMessage({ id, kind: "started" });
              });
            `,
                { eval: true },
              )
            : new Worker(url);
        workers.push(worker);
        return worker;
      },
      onRequestStarted() {
        started.resolve();
      },
    });
    const pending = databaseWorker.readPath({
      absolutePath: databasePath,
      path: "data.sqlite",
    });
    const rejected = expect(pending).rejects.toThrow(/worker stopped unexpectedly/i);
    await started.promise;
    await workers[0]!.terminate();

    await rejected;
    expect(workers).toHaveLength(1);
    await expect(
      databaseWorker.readPath({
        absolutePath: databasePath,
        path: "data.sqlite",
      }),
    ).resolves.toMatchObject({ path: "data.sqlite" });
    expect(workers).toHaveLength(2);
  });

  it("cancels a queued edit before it can mutate or log", async () => {
    const root = await createTestScratch("dohc-db-worker-cancel-");
    const largePath = join(root, "large.sqlite");
    const editPath = join(root, "data.sqlite");
    seedDatabase(largePath);
    seedDatabase(editPath);
    const paths = editPaths(root);
    const databaseWorker = owner();
    const activeRead = databaseWorker.readPath({
      absolutePath: largePath,
      path: "large.sqlite",
    });
    const abort = new AbortController();
    const cancelled = databaseWorker.editPath({
      absolutePath: editPath,
      path: "data.sqlite",
      ...paths,
      edit: UPDATE,
      operation: operation("op-cancelled"),
      signal: abort.signal,
    });
    abort.abort();

    await expect(cancelled).rejects.toThrow("Database edit was cancelled.");
    await activeRead;
    expect(readDatabaseSnapshotAtPath(editPath, "data.sqlite").tables[0]?.rows[0]?.value).toBe(
      "start",
    );
    await expect(readFile(paths.logPath, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});
