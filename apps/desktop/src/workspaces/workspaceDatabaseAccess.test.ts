import { databaseFolderName, databaseOpLogPath } from "@dohc/workspace-core";
import { chmod, copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createWorkspaceDatabaseAccess,
  createWorkspaceDatabaseWorkerOwner,
} from "./workspaceDatabase";
import type { WorkspaceDatabaseWorkerOwner } from "./workspaceDatabaseWorker";
import type { DatabaseEdit } from "./workspaceDatabaseTypes";
import { prepareWorkspaceFileRead } from "./workspaceAssets";
import { createTestScratch } from "./testTemp";
import { openedLocalState } from "../testing/preparedLocalState";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (path: string) => {
    exec(sql: string): void;
    prepare(sql: string): { get(): Record<string, unknown> | undefined };
    close(): void;
  };
};
const owners: WorkspaceDatabaseWorkerOwner[] = [];
afterEach(async () => {
  await Promise.all(owners.splice(0).map((owner) => owner.dispose()));
});
const edit: DatabaseEdit = {
  table: "items",
  op: "update",
  pkColumn: "id",
  rowId: 1,
  payload: { value: "changed" },
};
const author = { kind: "agent", agentId: "fixture-agent", onBehalfOf: "local", depth: 0 } as const;

async function fixture() {
  const rootPath = await createTestScratch("desktop-database-access-");
  const workspace = { workspaceId: "workspace-a", rootPath };
  const path = join(rootPath, "data.sqlite");
  const db = new DatabaseSync(path);
  try {
    db.exec(
      "CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT); INSERT INTO items VALUES (1, 'first'), (2, 'second');",
    );
  } finally {
    db.close();
  }
  await openedLocalState(workspace);
  const requests: string[] = [];
  const worker = createWorkspaceDatabaseWorkerOwner({
    onRequestStarted: (request) => {
      requests.push(request.kind);
    },
  });
  owners.push(worker);
  const access = createWorkspaceDatabaseAccess(worker);
  const folder = databaseFolderName("data.sqlite");
  return {
    rootPath,
    workspace,
    path,
    requests,
    ...access,
    input: { workspace, relativePath: "data.sqlite", edit, author, nowMs: 1_700_000_000_000 },
    logPath: join(rootPath, databaseOpLogPath("data.sqlite")),
    counterFolder: join(rootPath, ".dohc", "local", "databases", folder),
    counterShown: `.dohc/local/databases/${folder}`,
  };
}

async function writeCounter(folder: string, last: number) {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(folder, "state.sqlite"));
  try {
    db.exec(
      `CREATE TABLE database_operation_state (key TEXT PRIMARY KEY, value INTEGER NOT NULL); INSERT INTO database_operation_state VALUES ('last_version', ${last});`,
    );
  } finally {
    db.close();
  }
}

function lastNumber(folder: string) {
  const db = new DatabaseSync(join(folder, "state.sqlite"));
  try {
    return db.prepare("SELECT value FROM database_operation_state WHERE key = 'last_version'").get()
      ?.value;
  } finally {
    db.close();
  }
}

async function loggedNumbers(logPath: string) {
  return (await readFile(logPath, "utf8"))
    .trim()
    .split("\n")
    .map((line) => (JSON.parse(line) as { version: number }).version);
}

describe("desktop database access", () => {
  it("refuses a prepared file replaced before a worker read", async () => {
    const f = await fixture();
    const prepared = await prepareWorkspaceFileRead(f.rootPath, "data.sqlite");
    await rename(f.path, join(f.rootPath, "original.sqlite"));
    await copyFile(join(f.rootPath, "original.sqlite"), f.path);
    await expect(f.workerDatabaseReader().readPrepared("data.sqlite", prepared)).rejects.toThrow();
    expect(f.requests).toEqual([]);
  });

  it("persists the supplied operation identity and author with the real database edit", async () => {
    const f = await fixture();
    const result = await f.editWorkspaceDatabaseInWorker({
      ...f.input,
      relativePath: "./data.sqlite",
      operationId: "operation-a",
    });
    expect(result).toMatchObject({
      path: "data.sqlite",
      table: "items",
      page: {
        rows: [
          { id: 1, value: "changed" },
          { id: 2, value: "second" },
        ],
      },
    });
    const operations = (await readFile(join(f.rootPath, databaseOpLogPath("data.sqlite")), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(operations).toEqual([
      expect.objectContaining({
        operationId: "operation-a",
        databasePath: "data.sqlite",
        table: "items",
        op: "update",
        rowId: "1",
        payload: { value: "changed" },
        appliedAt: f.input.nowMs,
        author,
      }),
    ]);
    expect(
      (
        await f
          .workerDatabaseReader()
          .readPageBytes("data.sqlite", await readFile(f.path), "items", 0)
      ).rows[0]?.value,
    ).toBe("changed");
  });
});

// Each computer numbers a database's operations with its own counter, in
// `.dohc/local`, which iCloud Drive skips. The operations log stays in
// `.dohc/databases`, which syncs.
describe("this computer's operation counter", () => {
  // A counter planted at 2 would give out number 3, which the log already holds.
  it.skipIf(process.platform === "win32")(
    "refuses a counter others can write, gives out no number, and leaves it in place",
    async () => {
      const f = await fixture();
      await mkdir(join(f.logPath, ".."), { recursive: true });
      await writeFile(
        f.logPath,
        [1, 2, 3, 4, 5].map((version) => `${JSON.stringify({ version })}\n`).join(""),
      );
      await writeCounter(f.counterFolder, 2);
      const before = await readFile(f.path);
      await chmod(join(f.counterFolder, "state.sqlite"), 0o666);

      await expect(f.editWorkspaceDatabaseInWorker(f.input)).rejects.toThrow(
        `dohc can't trust a file in ${f.counterShown}. Remove that folder, then try again.`,
      );

      expect(f.requests).toEqual([]);
      expect(await loggedNumbers(f.logPath)).toEqual([1, 2, 3, 4, 5]);
      expect(await readFile(f.path)).toEqual(before);
      expect(lastNumber(f.counterFolder)).toBe(2);
      await rm(f.counterFolder, { recursive: true });
      expect(await f.editWorkspaceDatabaseInWorker(f.input)).toMatchObject({ version: 6 });
    },
  );
});
