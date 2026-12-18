import { lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readPendingMaterializationPaths } from "./sharedView";
import {
  engine,
  harness,
  seedSharedFiles,
  scope,
  applyShareViewPathMove,
  applyShareViewPathDelete,
  storePaths,
  exists,
} from "./shareViewFileOps.fixture";

describe("share-view file operations through the real store", () => {
  it.skipIf(engine.missing)(
    "refuses to delete a folder that holds files no moment describes",
    async () => {
      const view = await harness("dohc-share-delete-dir-local-", "edit");
      await seedSharedFiles(view, [
        { path: "docs/plans/one.md", text: "one\n" },
        { path: "docs/plans/two.md", text: "two\n" },
      ]);
      await writeFile(join(view.rootPath, "docs", "plans", "mine.md"), "mine\n", "utf8");

      await expect(
        applyShareViewPathDelete({
          ...scope(view),
          relativePath: "docs/plans",
        }),
        "deleting a folder removes it whole, destroying the files under it the store never held",
      ).rejects.toThrow(
        "docs/plans holds 1 file that is not part of this shared view: docs/plans/mine.md. Move it out of the folder first.",
      );

      await expect(readFile(join(view.rootPath, "docs", "plans", "mine.md"), "utf8")).resolves.toBe(
        "mine\n",
      );
      expect(await storePaths(view)).toEqual(["docs/plans/one.md", "docs/plans/two.md"]);
    },
    60_000,
  );

  it.skipIf(engine.missing)(
    "refuses to rename a tracked folder something outside dohc replaced with a symlink to another directory",
    async () => {
      const view = await harness("dohc-share-rename-folder-symlink-", "edit");
      await seedSharedFiles(view, [
        { path: "docs/plans/one.md", text: "one\n" },
        { path: "docs/plans/two.md", text: "two\n" },
      ]);
      const linkTarget = join(view.rootPath, "elsewhere");
      await mkdir(linkTarget);
      await writeFile(join(linkTarget, "one.md"), "recipient one\n", "utf8");
      await writeFile(join(linkTarget, "two.md"), "recipient two\n", "utf8");
      await rm(join(view.rootPath, "docs", "plans"), {
        recursive: true,
        force: true,
      });
      await symlink(linkTarget, join(view.rootPath, "docs", "plans"), "junction");

      await expect(
        applyShareViewPathMove({
          ...scope(view),
          fromPath: "docs/plans",
          toPath: "docs/roadmap",
        }),
        "renaming a folder a symlink replaced follows the link per leaf and destroys the recipient's files at its target",
      ).rejects.toThrow(
        "dohc did not rename docs/plans. docs/plans replaces this shared folder with a link or another entry. Restore the folder or move the conflicting entry.",
      );

      expect(
        (await lstat(join(view.rootPath, "docs", "plans"))).isSymbolicLink(),
        "the symlink standing in for the folder must survive a refused rename",
      ).toBe(true);
      await expect(readFile(join(linkTarget, "one.md"), "utf8")).resolves.toBe("recipient one\n");
      await expect(readFile(join(linkTarget, "two.md"), "utf8")).resolves.toBe("recipient two\n");
      expect(await storePaths(view)).toEqual(["docs/plans/one.md", "docs/plans/two.md"]);
      expect(await exists(join(view.rootPath, "docs", "roadmap"))).toBe(false);
      await expect(readPendingMaterializationPaths(view.rootPath)).resolves.toEqual(new Set());
    },
    60_000,
  );
});
