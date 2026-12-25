import { access, lstat, mkdir, readFile, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { openedLocalState } from "../testing/preparedLocalState";
import { createTestScratch } from "./testTemp";
import { scheduleRecoveryPrune, waitForRecoveryPrune } from "./workspaceDeleteRecovery";

const workspaceAt = (rootPath: string) => ({ workspaceId: "prune", rootPath });

async function opened(prefix: string) {
  const root = await createTestScratch(prefix);
  await openedLocalState(workspaceAt(root));
  return root;
}

function scheduledPrune(root: string): () => Promise<void> {
  let run: (() => unknown) | undefined;
  const immediate = globalThis.setImmediate;
  const scheduling = vi.spyOn(globalThis, "setImmediate").mockImplementationOnce((callback) => {
    run = callback;
    return immediate(() => undefined);
  });
  try {
    scheduleRecoveryPrune(workspaceAt(root));
  } finally {
    scheduling.mockRestore();
  }
  if (!run) throw new Error("Prune was not scheduled");
  const scheduled = run;
  return async () => {
    scheduled();
    await waitForRecoveryPrune(root);
  };
}

const expiredName = `delete-${"a".repeat(64)}.json`;
const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1_000);

describe("recovery pruning", () => {
  it("removes expired recovery records while keeping recent records, unfinished moves and staged contents", async () => {
    const root = await opened("prune-existing-");
    const trash = join(root, ".dohc", "local", "trash");
    await mkdir(trash, { recursive: true });
    const recent = `move-${"b".repeat(64)}.json`;
    // A move dohc stopped during still waits for an open to put it back.
    const unfinished = `replace-${"c".repeat(64)}.json`;
    const staged = "delete-staged-notes";
    for (const name of [expiredName, recent, unfinished, staged])
      await writeFile(join(trash, name), name);
    for (const name of [expiredName, unfinished, staged]) await utimes(join(trash, name), old, old);
    await scheduledPrune(root)();
    await expect(access(join(trash, expiredName))).rejects.toMatchObject({ code: "ENOENT" });
    for (const name of [recent, unfinished, staged])
      expect(await readFile(join(trash, name), "utf8")).toBe(name);
  });

  it("does not prune through a trash link pointing outside the workspace", async () => {
    const root = await opened("prune-linked-");
    const target = await createTestScratch("prune-outside-");
    const record = join(target, expiredName);
    await writeFile(record, "keep");
    await utimes(record, old, old);
    const trash = join(root, ".dohc", "local", "trash");
    await symlink(target, trash, process.platform === "win32" ? "junction" : "dir");
    await scheduledPrune(root)();
    expect(await readFile(record, "utf8")).toBe("keep");
    expect((await lstat(trash)).isSymbolicLink()).toBe(true);
  });
});
