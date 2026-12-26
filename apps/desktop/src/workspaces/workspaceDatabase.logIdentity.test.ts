import * as fs from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { editDatabaseAtPath, readDatabaseSnapshotAtPath } from "./workspaceDatabaseCore";
import { createTestScratch } from "./testTemp";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open) };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(fs.open).mockReset();
});

it("refuses a log replaced after open before appending any edit", async () => {
  const { root, input } = await editFixture();
  const { logPath, absolutePath } = input;
  const replacement = join(root, "replacement.jsonl");
  const parked = join(root, "original.jsonl");
  await fs.writeFile(replacement, "replacement\n");
  const open = fs.open;
  vi.mocked(fs.open).mockImplementationOnce(async (...args: Parameters<typeof fs.open>) => {
    const handle = await open(...args);
    await fs.rename(logPath, parked);
    await fs.rename(replacement, logPath);
    return handle;
  });
  await expect(editDatabaseAtPath(input)).rejects.toThrow(
    /changed while dohc opened it.*Stop other programs.*Then retry\./,
  );
  expect(await fs.readFile(logPath, "utf8")).toBe("replacement\n");
  expect(await fs.readFile(parked, "utf8")).toBe("");
  expect(readDatabaseSnapshotAtPath(absolutePath, "data.sqlite").tables[0]?.rows[0]?.value).toBe(
    "before",
  );
}, 30_000);

async function editFixture() {
  const root = await createTestScratch("dohc-database-log-open-");
  const absolutePath = join(root, "data.sqlite");
  const db = new DatabaseSync(absolutePath);
  try {
    db.exec(
      "CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT); INSERT INTO items VALUES (1, 'before')",
    );
  } finally {
    db.close();
  }
  const directory = join(root, "storage");
  await fs.mkdir(directory);
  const logPath = join(directory, "operations.jsonl");
  await fs.writeFile(logPath, "");
  const edit = {
    table: "items",
    op: "update",
    pkColumn: "id",
    rowId: 1,
    payload: { value: "changed" },
  } as const;
  return {
    root,
    input: {
      absolutePath,
      resultPath: "data.sqlite",
      logPath,
      statePath: join(directory, "state.sqlite"),
      edit,
      storageIdentity: await fs.lstat(directory, { bigint: true }),
      operation: {
        operationId: "open",
        databasePath: "data.sqlite",
        table: "items",
        op: "update",
        rowId: "1",
        payload: edit.payload,
        appliedAt: 1,
        author: { kind: "user", userId: "local" },
      } as const,
    },
  };
}

it("refuses a hard-linked log in the worker without relying on the main-process guard", async () => {
  const { root, input } = await editFixture();
  const target = join(root, "other-log.jsonl");
  await fs.link(input.logPath, target);
  await expect(editDatabaseAtPath(input)).rejects.toThrow(/has another link/);
  expect(await fs.readFile(target, "utf8")).toBe("");
  await expect(fs.lstat(input.statePath)).rejects.toMatchObject({ code: "ENOENT" });
  expect(
    readDatabaseSnapshotAtPath(input.absolutePath, "data.sqlite").tables[0]?.rows[0]?.value,
  ).toBe("before");
});
