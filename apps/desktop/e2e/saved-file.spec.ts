import { unlink } from "node:fs/promises";
import { join } from "node:path";

import { expect, test } from "@playwright/test";
import { launchDesktopApp } from "./helpers/desktopApp";
import { readHistoryMoments } from "./helpers/history";
import {
  createTempWorkspace,
  writeWorkspaceFiles,
  openWorkspaceFromFirstRun,
  cleanupDesktopWorkspace,
} from "./helpers/workspace";

test("a saved change never opens a replacement at the same path", async () => {
  const workspace = await createTempWorkspace();
  let app: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const path = "Brief.md";
  try {
    await writeWorkspaceFiles(workspace, [
      { path, contents: "Old work" },
      { path: "Another.md", contents: "Other work" },
    ]);
    app = await launchDesktopApp({ workspace });
    const { page } = app;
    const { workspaceId } = await openWorkspaceFromFirstRun(page, workspace);
    const history = () => readHistoryMoments(page, workspaceId, path);
    await expect.poll(async () => (await history())?.[0]?.objectId).toBeTruthy();
    const original = (await history())?.[0]?.objectId;
    if (!original) throw new Error("Missing original file in History");
    const link = (file: string, expectedObjectId: string) =>
      page.evaluate(
        ({ workspaceId, file, expectedObjectId }) =>
          window.dohcDesktop!.makeWorkReference({
            workspaceId,
            target: { kind: "file", path: file, expectedObjectId },
          }),
        { workspaceId, file, expectedObjectId },
      );
    const first = await link(path, original);
    const moved = "This file moved or is no longer available. Check History.";
    await expect(link("Another.md", original)).rejects.toThrow(moved);
    await unlink(join(workspace.rootPath, path));
    await expect
      .poll(async () => (await history())?.some((m) => m.operation === "delete"), {
        timeout: 15000,
      })
      .toBe(true);
    await expect(link(path, original)).rejects.toThrow(moved);
    // A disk write at the same path can revive the original object. Move a
    // different tracked file here so we know it has its own identity.
    const current = (await readHistoryMoments(page, workspaceId, "Another.md"))?.[0]?.objectId;
    if (!current || current === original) throw new Error("Missing second file in History");
    await page.evaluate(
      ({ workspaceId, path }) =>
        window.dohcDesktop!.moveWorkspacePath({
          workspaceId,
          fromPath: "Another.md",
          toPath: path,
        }),
      { workspaceId, path },
    );
    await expect(link(path, original)).rejects.toThrow(moved);
    expect(await link(path, current)).not.toBe(first);
  } finally {
    await cleanupDesktopWorkspace(app, workspace);
  }
});
