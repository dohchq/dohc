import { databaseFolderName, databaseOpLogPath } from "@dohc/workspace-core";
import { lstat, mkdir, readFile, readdir, readlink, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createWorkspaceDatabaseAccess } from "./workspaceDatabase";
import { readDatabaseSnapshotAtPath } from "./workspaceDatabaseCore";
import {
  createWorkspaceDatabaseWorkerOwner,
  type WorkspaceDatabaseWorkerOwner,
} from "./workspaceDatabaseWorker";
import { createTestScratch } from "./testTemp";
import { openedLocalState } from "../testing/preparedLocalState";

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");
const AUTHOR = { kind: "user", userId: "local" } as const;
const EDIT = {
  table: "items",
  op: "update",
  pkColumn: "id",
  rowId: 1,
  payload: { value: "changed" },
} as const;
let base: string;
let root: string;
let worker: WorkspaceDatabaseWorkerOwner;

beforeEach(async () => {
  base = await createTestScratch("dohc-database-links-");
  root = join(base, "workspace");
  await mkdir(root);
  await openedLocalState({ workspaceId: "links", rootPath: root });
  const db = new DatabaseSync(join(root, "data.sqlite"));
  try {
    db.exec(
      "CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT); INSERT INTO items VALUES (1, 'before')",
    );
  } finally {
    db.close();
  }
  worker = createWorkspaceDatabaseWorkerOwner();
}, 30_000);
afterEach(async () => {
  await worker.dispose();
});

const run = () =>
  createWorkspaceDatabaseAccess(worker).editWorkspaceDatabaseInWorker({
    workspace: { workspaceId: "links", rootPath: root },
    relativePath: "data.sqlite",
    edit: EDIT,
    author: AUTHOR,
    nowMs: 1,
  });

async function tree(path: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const name of await readdir(path, { recursive: true })) {
    const child = join(path, name);
    if ((await lstat(child)).isFile()) result[name] = (await readFile(child)).toString("hex");
    else result[name] = "directory";
  }
  return result;
}

function counterPath(): string {
  return join(
    root,
    ".dohc",
    "local",
    "databases",
    databaseFolderName("data.sqlite"),
    "state.sqlite",
  );
}

function rowValue(): unknown {
  return readDatabaseSnapshotAtPath(join(root, "data.sqlite"), "data.sqlite").tables[0]?.rows[0]
    ?.value;
}

it("refuses a linked operation counter without touching its target", async () => {
  const path = counterPath();
  const outside = join(base, "outside");
  const target = join(outside, "state.sqlite");
  await mkdir(dirname(path), { recursive: true });
  await mkdir(outside);
  new DatabaseSync(target).close();
  await symlink(target, path, "file");
  const link = await readlink(path);
  const before = await tree(outside);
  const outcome = await run().then(
    () => null,
    (error: unknown) => error,
  );
  expect(await tree(outside)).toEqual(before);
  expect(rowValue()).toBe("before");
  expect((await lstat(path)).isSymbolicLink()).toBe(true);
  expect(await readlink(path)).toBe(link);
  expect(outcome).toBeInstanceOf(Error);
  expect((outcome as Error).message).toMatch(
    /dohc can't trust a file in .dohc\/local\/databases\/.*Remove that folder, then try again\./,
  );
  await expect(lstat(join(root, databaseOpLogPath("data.sqlite")))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("refuses a junction at the log's folder before creating any target folders", async () => {
  const path = dirname(join(root, databaseOpLogPath("data.sqlite")));
  const outside = join(base, "outside");
  await mkdir(dirname(path), { recursive: true });
  await mkdir(outside);
  await symlink(outside, path, process.platform === "win32" ? "junction" : "dir");
  const outcome = await run().then(
    () => null,
    (error: unknown) => error,
  );
  expect(await readdir(outside)).toEqual([]);
  expect(rowValue()).toBe("before");
  expect((await lstat(path)).isSymbolicLink()).toBe(true);
  expect(outcome).toBeInstanceOf(Error);
  expect((outcome as Error).message).toContain(relative(root, path).replaceAll("\\", "/"));
  expect((outcome as Error).message).toMatch(
    /A link is at .*must be a real folder\. Remove or rename that link\. Then retry\./,
  );
});
