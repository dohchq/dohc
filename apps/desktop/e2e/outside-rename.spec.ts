import { expect, test } from "@playwright/test";
import { readFile, readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { launchDesktopApp } from "./helpers/desktopApp";
import { withEngineDb } from "./helpers/engineDb";
import { DOCUMENT_END } from "./helpers/keys";
import {
  cleanupDesktopWorkspace,
  createCanvas,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  placeCanvasFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

test("a note open in a widget follows a rename made outside dohc", async () => {
  test.setTimeout(120_000);
  const temp = await createTempWorkspace();
  const at = (path: string) => join(temp.rootPath, path);
  const objectAt = (path: string) =>
    withEngineDb(temp.rootPath, (db) => {
      const row = db.prepare("SELECT object_id AS id FROM snapshots WHERE path = ?").get(path);
      return (row as { id: string } | undefined)?.id ?? null;
    });
  await writeWorkspaceFiles(temp, [{ path: "Plan.md", contents: "# Plan\n\nBring tape.\n" }]);
  const desktop = await launchDesktopApp({ workspace: temp });
  const { page } = desktop;
  try {
    await openWorkspaceFromFirstRun(page, temp);
    await createCanvas(page);
    const placed = await placeCanvasFile(page, "Plan.md");
    const card = page.locator(`[data-cv-id="${await placed.getAttribute("data-cv-id")}"]`);
    const editor = card.getByTestId("markdown-editor");
    await expect(editor).toContainText("Bring tape.");
    await editor.click();
    await page.keyboard.press(DOCUMENT_END);
    await page.keyboard.type(" And scissors.");
    await expect.poll(() => readFile(at("Plan.md"), "utf8")).toContain("And scissors.");
    const plan = objectAt("Plan.md");
    // A file renamed within moments of a save is not paired with its old name.
    await page.waitForTimeout(5_000);

    await rename(at("Plan.md"), at("Fair plan.md"));
    await expect.poll(() => objectAt("Fair plan.md"), { timeout: 15_000 }).toBe(plan);
    await expect(card).toContainText("Fair plan");
    await expect(card).not.toContainText("deleted while you had it open");
    await expect(editor).toContainText("And scissors.");
    await editor.click();
    await page.keyboard.press(DOCUMENT_END);
    await page.keyboard.type(" After the rename.");
    await expect.poll(() => readFile(at("Fair plan.md"), "utf8")).toContain("After the rename.");
    expect(await readdir(temp.rootPath)).not.toContain("Plan.md");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
