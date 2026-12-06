import { expect, test } from "@playwright/test";
import { readdir, readFile } from "node:fs/promises";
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
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch {
    return null;
  }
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

    const board = explorerRow(page, "board");
    await board.click({ button: "right" });
    await menu.getByRole("menuitem", { name: "Set icon…" }).click();
    await picker.getByRole("button", { name: "Use 🚀" }).click();
    await expect
      .poll(() => readJson(join(temp.rootPath, "board", "dohc.json")))
      .toEqual({ title: "Team board", icon: "🚀" });
    await expect(board).toContainText("🚀", { timeout: 20_000 });

    await board.click({ button: "right" });
    await menu.getByRole("menuitem", { name: "Set icon…" }).click();
    await expect(picker).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(picker).toHaveCount(0);

    await openExplorerHome(page);
    await expect(page.locator('[data-testid="sites-row"][data-root="demo"]')).toContainText("🌱", {
      timeout: 20_000,
    });
    await expect(page.locator('[data-testid="sites-row"][data-root="board"]')).toContainText("🚀");
    await page.screenshot({ path: test.info().outputPath("icon-home.png") });

    const homeDemo = page.locator('[data-testid="sites-row"][data-root="demo"]');
    await homeDemo.focus();
    await page.keyboard.press("Shift+F10");
    await menu.getByRole("menuitem", { name: "Set icon…" }).click();
    await expect(picker).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(picker).toHaveCount(0);
    await expect(homeDemo).toBeFocused();

    await showExplorerFiles(page);
    await board.click({ button: "right" });
    await menu.getByRole("menuitem", { name: "Set icon…" }).click();
    await picker.getByTestId("page-icon-remove").click();
    await expect
      .poll(() => readJson(join(temp.rootPath, "board", "dohc.json")))
      .toEqual({ title: "Team board" });
    await expect(board).not.toContainText("🚀", { timeout: 20_000 });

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

test("Set icon… gives document and data Collections an emoji from Explorer and the Collection header", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;

  try {
    await writeWorkspaceFiles(temp, [
      {
        path: "tasks/collection.yaml",
        contents: "version: 1\nname: Tasks\nfields:\n  Done:\n    type: checkbox\n",
      },
    ]);
    desktop = await launchDesktopApp({ workspace: temp });
    const page = desktop.page;
    const workspace = await openWorkspaceFromFirstRun(page, temp);
    await waitForWorkspaceFile(page, workspace.workspaceId, "tasks/collection.yaml");

    const menu = page.getByTestId("explorer-menu");
    const picker = page.getByTestId("page-icon-picker");

    // Document Collection: set from Files, verify in header and Home, then change from header.
    const tasks = explorerRow(page, "tasks");
    await expect(tasks).toBeVisible({ timeout: 20_000 });
    await tasks.click({ button: "right" });
    await menu.getByRole("menuitem", { name: "Set icon…" }).click();
    await expect(picker).toBeVisible();
    await picker.getByRole("button", { name: "Use ✅" }).click();
    await expect(picker).toHaveCount(0);
    await expect
      .poll(() => readFile(join(temp.rootPath, "tasks", "collection.yaml"), "utf8"), {
        timeout: 15_000,
      })
      .toContain("icon: ✅");
    await expect(tasks).toContainText("✅", { timeout: 20_000 });

    await tasks.click();
    const collectionIcon = page.getByTestId("collection-icon");
    await expect(collectionIcon).toContainText("✅", { timeout: 15_000 });
    await collectionIcon.click();
    await expect(picker).toBeVisible();
    await picker.getByRole("button", { name: "Use 🎯" }).click();
    await expect(picker).toHaveCount(0);
    await expect(collectionIcon).toContainText("🎯", { timeout: 15_000 });
    await expect
      .poll(() => readFile(join(temp.rootPath, "tasks", "collection.yaml"), "utf8"), {
        timeout: 15_000,
      })
      .toContain("icon: 🎯");

    // Data Collection: create via UI, set and remove icon from Explorer and header, pin, and save a view.
    await openExplorerHome(page);
    const collectionsSection = page.locator('section[aria-label="Collections"]');
    await expect(
      collectionsSection.locator('[data-testid="home-row"][data-path="tasks"]'),
    ).toContainText("🎯", { timeout: 20_000 });
    await page.getByTestId("explorer-collections-add").click();
    const nameInput = page.getByRole("textbox", { name: "Collection name" });
    await expect(nameInput).toBeVisible({ timeout: 15_000 });
    await nameInput.fill("Expenses");
    await page.getByRole("button", { name: "Create Collection" }).click();
    await expect(nameInput).toHaveCount(0, { timeout: 20_000 });

    const expensesRow = collectionsSection.locator(
      '[data-testid="home-row"][data-path="Expenses"]',
    );
    await expect(expensesRow).toBeVisible({ timeout: 20_000 });
    await expensesRow.click({ button: "right" });
    await menu.getByRole("menuitem", { name: "Set icon…" }).click();
    await expect(picker).toBeVisible();
    await picker.getByRole("button", { name: "Use 📊" }).click();
    await expect(picker).toHaveCount(0);
    await expect(expensesRow).toContainText("📊", { timeout: 20_000 });
    await expect(collectionIcon).toContainText("📊", { timeout: 15_000 });
    await page.screenshot({ path: test.info().outputPath("icon-collection.png") });

    const readDataCollectionState = async (): Promise<{
      icon: string | null;
      views: string[];
    } | null> => {
      const viewsDir = join(temp.rootPath, "collection-views");
      const datasets = await readdir(viewsDir).catch(() => []);
      for (const datasetId of datasets) {
        const tables = await readdir(join(viewsDir, datasetId)).catch(() => []);
        for (const file of tables) {
          const parsed = (await readJson(join(viewsDir, datasetId, file))) as {
            icon?: string;
            views?: Array<{ name: string }>;
          } | null;
          if (parsed) {
            return {
              icon: parsed.icon ?? null,
              views: parsed.views?.map((view) => view.name) ?? [],
            };
          }
        }
      }
      return null;
    };
    await expect
      .poll(readDataCollectionState, { timeout: 15_000 })
      .toEqual({ icon: "📊", views: [] });

    // Saving a view right after Explorer created the views file persists both view and icon.
    await page.getByRole("button", { name: "Add a view" }).click();
    await page.getByRole("textbox", { name: "Name", exact: true }).fill("Saved");
    await page.getByRole("button", { name: "Create view" }).click();
    await expect(page.getByRole("button", { name: "Saved" })).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(readDataCollectionState, { timeout: 15_000 })
      .toEqual({ icon: "📊", views: ["Saved"] });

    // Pinning the data Collection from Home pins the Collection row with its emoji.
    await expensesRow.click({ button: "right" });
    await menu.getByRole("menuitem", { name: "Pin" }).click();
    const pinnedSection = page.locator('section[aria-label="Pinned"]');
    await expect(
      pinnedSection.locator('[data-testid="home-row"][data-path="Expenses"]'),
    ).toContainText("📊", { timeout: 15_000 });

    // Removing the icon from Explorer clears the open header, Pinned, and Collections rows.
    await expensesRow.click({ button: "right" });
    await menu.getByRole("menuitem", { name: "Set icon…" }).click();
    await expect(picker).toBeVisible();
    await picker.getByTestId("page-icon-remove").click();
    await expect(picker).toHaveCount(0);
    await expect
      .poll(readDataCollectionState, { timeout: 15_000 })
      .toEqual({ icon: null, views: ["Saved"] });
    await expect(expensesRow).not.toContainText("📊", { timeout: 20_000 });
    await expect(collectionIcon).not.toContainText("📊", { timeout: 15_000 });

    await expect(page.getByTestId("workspace-shell-error")).toHaveCount(0);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
