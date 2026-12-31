import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileSetTrip } from "./fixtures/fileSetTrip";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import {
  cameraStill,
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  writeWorkspaceFiles,
} from "./helpers/workspace";

test("line up file sets, bring in the missing count and undo both choices", async () => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await writeWorkspaceFiles(workspace, fileSetTrip);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await openWorkspaceFromFirstRun(page, workspace);
    await button("Start with files").click();
    await button("3 sets by name").click();
    await button("Pick 9 files").click();
    await button("Undo pick").click();
    await expect(button("Start canvas")).toBeDisabled();
    await button("Pick 9 files").click();
    await button("Remove Counts/Market.csv").click();
    await button("Start with 8 files").click();
    const canvas = page.locator("[data-current-canvas]");
    const widgets = canvas.locator('[data-cv-kind="file"]');
    const positions = () =>
      widgets.evaluateAll((elements) =>
        elements.map((el) => [el.getAttribute("data-cv-id"), (el as HTMLElement).style.transform]),
      );
    const arrange = button("Line up 3 sets by name · 1 gap");
    await expect(arrange).toBeVisible();
    await cameraStill(page);
    const before = await positions();
    expect(before).toHaveLength(8);
    await arrange.click();
    await button("Next gap").click();
    await expect(canvas.getByRole("group", { name: "File sets" })).toContainText("No CSV here");
    await cameraStill(page);
    const aligned = await positions();
    expect(aligned).not.toEqual(before);
    await button("Add Counts/Market.csv").click();
    await expect(widgets).toHaveCount(9);
    const undo = () => canvas.locator(".cv-stage").press("ControlOrMeta+z");
    await undo();
    await expect.poll(positions).toEqual(aligned);
    await undo();
    await expect.poll(positions).toEqual(before);
    await expect(arrange).toBeVisible();
    await canvas
      .locator(".cv-stage")
      .press(process.platform === "darwin" ? "Meta+Shift+z" : "Control+y");
    await expect.poll(positions).toEqual(aligned);
    await expect(page.locator(".cv-saving")).toBeEmpty();
    for (const { path, contents } of fileSetTrip) {
      expect(await readFile(join(workspace.rootPath, path), "utf8")).toBe(contents);
    }
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("typing on the first empty canvas keeps the first key and the words that follow", async () => {
  const workspace = await createTempWorkspace();
  const desktop = await launchDesktopApp({ workspace });
  try {
    const { page } = desktop;
    await page.getByRole("button", { name: "Create folder and canvas" }).click();
    const canvas = page.locator("[data-current-canvas]");
    await expect(canvas.getByText("Start typing", { exact: false })).toBeVisible();
    await page.keyboard.type("zero minutes to midnight");
    const editor = canvas.getByTestId("markdown-editor");
    await expect(editor).toHaveText("zero minutes to midnight");
    await expect(editor).toBeFocused();
    await page.keyboard.type(".");
    await expect(editor).toHaveText("zero minutes to midnight.");
    await expect(canvas.locator('[data-cv-kind="file"]')).toHaveCount(1);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("start with two old notes, change the original, and reopen the same pair", async () => {
  test.setTimeout(120_000);
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    const originals = [
      { path: "studio/scene.md", contents: "Blue hour at the pier." },
      { path: "location/scene.md", contents: "The last ferry leaves at six." },
      { path: "unrelated.md", contents: "On a different canvas." },
    ];
    await writeWorkspaceFiles(workspace, originals);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    const start = page.getByRole("button", { name: "Start with files", exact: true });
    await start.click();
    const panel = page.getByRole("dialog", { name: "Start with files" });
    await panel.getByRole("button", { name: "studio/scene.md", exact: true }).click();
    await panel.getByRole("searchbox").fill("location");
    await panel.getByRole("button", { name: "location/scene.md", exact: true }).click();
    await panel.getByRole("button", { name: "Start with 2 files" }).click();
    const selector = '[data-current-canvas] [data-cv-kind="file"]';
    await expect(page.locator(selector)).toHaveCount(2);
    const scene = page
      .locator(selector)
      .filter({ has: page.locator(".cv-heading", { hasText: "studio" }) });
    await expect(scene).toHaveCount(1, { timeout: 5000 });
    const editor = scene.getByTestId("markdown-editor");
    await expect(editor).toContainText("Blue hour");
    await editor.click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("Sunrise at the pier.");
    await expect
      .poll(() => readFile(join(workspace.rootPath, "studio/scene.md"), "utf8"))
      .toContain("Sunrise at the pier.");
    await expect(page.locator(".cv-saving")).toBeEmpty();
    await desktop.close();
    desktop = await launchDesktopApp({ workspace });
    const restored = desktop.page.locator(selector);
    await expect(restored).toHaveCount(2);
    await expect(restored.filter({ hasText: "Sunrise at the pier." })).toHaveCount(1);
    await expect(restored.filter({ hasText: "The last ferry" })).toHaveCount(1);
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
    expect(await readFile(join(workspace.rootPath, "location/scene.md"), "utf8")).toBe(
      "The last ferry leaves at six.",
    );
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
