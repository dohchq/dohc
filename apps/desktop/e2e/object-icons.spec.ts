import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { launchDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  explorerRow,
  openExplorerHome,
  openWorkspaceFromFirstRun,
  showExplorerFiles,
  waitForWorkspaceFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

async function readJson(path: string): Promise<unknown> {
  return await readFile(path, "utf8").then(
    (text) => JSON.parse(text) as unknown,
    () => null,
  );
}

test("Set icon… gives a page and an app an emoji from the Explorer menu", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;

  try {
    await writeWorkspaceFiles(temp, [
      { path: "trip.md", contents: "# Trip\n\nPack light.\n" },
      { path: "demo/index.html", contents: "<!doctype html><title>Demo</title><main>Demo</main>" },
      {
        path: "board/index.html",
        contents: "<!doctype html><title>Board</title><main>Board</main>",
      },
      { path: "board/dohc.json", contents: '{\n  "title": "Team board"\n}\n' },
    ]);
    desktop = await launchDesktopApp({ workspace: temp });
    const page = desktop.page;
    const workspace = await openWorkspaceFromFirstRun(page, temp);
    await waitForWorkspaceFile(page, workspace.workspaceId, "trip.md");

    const menu = page.getByTestId("explorer-menu");
    const picker = page.getByTestId("page-icon-picker");

    // A page: Set icon… opens it with its header picker, leaving Source for
    // it, and the choice lands in its frontmatter and on its Explorer row.
    const trip = explorerRow(page, "trip.md");
    await trip.click();
    const sourceToggle = page.getByTestId("markdown-source-toggle");
    await expect(sourceToggle).toBeVisible({ timeout: 15_000 });
    await sourceToggle.click();
    await expect(page.getByTestId("page-identity")).toBeHidden();
    await trip.click({ button: "right" });
    await menu.getByRole("menuitem", { name: "Set icon…" }).click();
    await expect(picker).toBeVisible({ timeout: 15_000 });
    await picker.getByRole("button", { name: "Use 🚀" }).click();
    await expect(picker).toHaveCount(0);
    await expect(page.getByTestId("page-icon")).toContainText("🚀");
    await expect
      .poll(() => readFile(join(temp.rootPath, "trip.md"), "utf8"), { timeout: 15_000 })
      .toMatch(/^---\r?\nicon: 🚀\r?\n---/);
    await expect(trip).toContainText("🚀", { timeout: 15_000 });
    await page.screenshot({ path: test.info().outputPath("icon-page.png") });

    // An app with no dohc.json: the picker opens at the menu, and the choice
    // creates the file.
    const demo = explorerRow(page, "demo");
    await expect(demo).toBeVisible({ timeout: 20_000 });
    await demo.click({ button: "right" });
    await menu.getByRole("menuitem", { name: "Set icon…" }).click();
    await expect(picker).toBeVisible();
    await expect(picker.locator(":focus")).toHaveCount(1);
    await picker.getByRole("button", { name: "Use 🌱" }).click();
    await expect(picker).toHaveCount(0);
    await expect
      .poll(() => readJson(join(temp.rootPath, "demo", "dohc.json")))
      .toEqual({ icon: "🌱" });
    await expect(demo).toContainText("🌱", { timeout: 20_000 });

    // An app with its own dohc.json keeps its other keys.
    const board = explorerRow(page, "board");
    await board.click({ button: "right" });
    await menu.getByRole("menuitem", { name: "Set icon…" }).click();
    await picker.getByRole("button", { name: "Use 🚀" }).click();
    await expect
      .poll(() => readJson(join(temp.rootPath, "board", "dohc.json")))
      .toEqual({ title: "Team board", icon: "🚀" });
    await expect(board).toContainText("🚀", { timeout: 20_000 });

    // Escape closes the picker without a change.
    await board.click({ button: "right" });
    await menu.getByRole("menuitem", { name: "Set icon…" }).click();
    await expect(picker).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(picker).toHaveCount(0);

    // Home draws the app icons too.
    await openExplorerHome(page);
    await expect(page.locator('[data-testid="sites-row"][data-root="demo"]')).toContainText("🌱", {
      timeout: 20_000,
    });
    await expect(page.locator('[data-testid="sites-row"][data-root="board"]')).toContainText("🚀");
    await page.screenshot({ path: test.info().outputPath("icon-home.png") });

    // From a Home row's menu, Escape gives focus back to that row.
    const homeDemo = page.locator('[data-testid="sites-row"][data-root="demo"]');
    await homeDemo.focus();
    await page.keyboard.press("Shift+F10");
    await menu.getByRole("menuitem", { name: "Set icon…" }).click();
    await expect(picker).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(picker).toHaveCount(0);
    await expect(homeDemo).toBeFocused();

    // Remove icon takes the key out and leaves the rest.
    await showExplorerFiles(page);
    await board.click({ button: "right" });
    await menu.getByRole("menuitem", { name: "Set icon…" }).click();
    await picker.getByTestId("page-icon-remove").click();
    await expect
      .poll(() => readJson(join(temp.rootPath, "board", "dohc.json")))
      .toEqual({ title: "Team board" });
    await expect(board).not.toContainText("🚀", { timeout: 20_000 });

    // A plain folder offers no Set icon….
    await writeWorkspaceFiles(temp, [{ path: "notes/a.txt", contents: "a\n" }]);
    const notes = explorerRow(page, "notes");
    await expect(notes).toBeVisible({ timeout: 20_000 });
    await notes.click({ button: "right" });
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "Set icon…" })).toHaveCount(0);
    await page.keyboard.press("Escape");

    await expect(page.getByTestId("workspace-shell-error")).toHaveCount(0);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
