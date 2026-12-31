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

test("line up file sets, fill a middle gap and undo both choices", async () => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    const trip = fileSetTrip.filter(({ path }) => !path.endsWith(".csv"));
    await writeWorkspaceFiles(workspace, trip);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await openWorkspaceFromFirstRun(page, workspace);
    await button("Start with files").click();
    await button("3 sets by name").click();
    await button("Pick 6 files").click();
    await button("Undo pick").click();
    await expect(button("Start canvas")).toBeDisabled();
    await button("Pick 6 files").click();
    await button("Remove Posters/Jetty.svg").click();
    await button("Start with 5 files").click();
    const canvas = page.locator("[data-current-canvas]");
    const widgets = canvas.locator('[data-cv-kind="file"]');
    const sets = canvas.getByRole("group", { name: "File sets" });
    const follow = sets.getByRole("combobox", { name: "Follow file type" });
    const positions = () =>
      widgets.evaluateAll((elements) =>
        Object.fromEntries(
          elements.map((el) => {
            const { e: x, f: y } = new DOMMatrix((el as HTMLElement).style.transform);
            return [el.querySelector(".cv-heading > span")?.textContent ?? "", { x, y }] as const;
          }),
        ),
      );
    // Only the synthetic trip. Crop out the workspace switcher, window chrome and tabs.
    async function capture(name: string, posters: number) {
      await button("Fit to canvas").click();
      await cameraStill(page);
      const ready = canvas.locator(
        '[data-testid="image-backdrop-frame"]:not([data-pending-state])',
      );
      await expect(ready).toHaveCount(posters);
      await expect(page.getByTestId("workspace-shell-notice")).toHaveCount(0);
      const clip = await page.evaluate(() => ({
        x: 0,
        y: 70,
        width: innerWidth,
        height: innerHeight - 144,
      }));
      await page.screenshot({
        path: test.info().outputPath(name + ".png"),
        clip,
        scale: "css",
        animations: "disabled",
      });
    }
    const arrange = button("Line up 3 sets by name · 1 gap");
    await expect(arrange).toBeVisible();
    await cameraStill(page);
    const before = await positions();
    expect(Object.keys(before)).toHaveLength(5);
    await arrange.click();
    await button("Next gap").click();
    await expect(sets).toContainText("No Picture here");
    await cameraStill(page);
    const aligned = await positions();
    expect(aligned).not.toEqual(before);
    await expect(button("Place Posters/Jetty.svg")).toBeInViewport();
    await capture("file-sets-gap", 2);
    await button("Add Posters/Jetty.svg").click();
    const filled = {
      ...aligned,
      "Jetty.svg": { x: aligned["Beach.svg"].x, y: aligned.Jetty.y },
    };
    await expect.poll(positions).toEqual(filled);
    await expect(sets).toContainText("Jetty");
    await expect(sets).toContainText("2 / 3");
    await expect(button("Place Posters/Jetty.svg")).toBeHidden();
    await expect(button("Next gap")).toBeHidden();
    await capture("file-sets-filled", 3);

    await follow.selectOption("Picture");
    await cameraStill(page);
    const poster = widgets.filter({ has: page.getByText("Jetty.svg", { exact: true }) });
    await poster.locator(".cv-grip").dblclick();
    await expect(sets).toBeHidden();
    await poster.getByRole("button", { name: "Restore", exact: true }).click();
    await expect(follow).toHaveValue("Picture");
    await expect(sets).toContainText("2 / 3");
    const stage = canvas.locator(".cv-stage");
    const undo = () => stage.press("ControlOrMeta+z");
    const redo = () => stage.press(process.platform === "darwin" ? "Meta+Shift+z" : "Control+y");
    await undo();
    await expect.poll(positions).toEqual(aligned);
    await expect(button("Add Posters/Jetty.svg")).toBeVisible();
    await redo();
    await expect.poll(positions).toEqual(filled);
    await expect(follow).toHaveValue("Picture");

    // Removing the last row should make Next start at the first of the two left.
    await follow.selectOption({ label: "Whole row" });
    await button("Next row").click();
    await expect(sets).toContainText("3 / 3");
    await cameraStill(page);
    for (const name of ["Market", "Market.svg"]) {
      const grip = widgets
        .locator(".cv-grip")
        .filter({ has: page.getByText(name, { exact: true }) });
      await grip.click({ modifiers: ["Shift"] });
    }
    await expect(canvas.locator("[data-cv-selected]")).toHaveCount(2);
    await page.keyboard.press("Delete");
    await expect(widgets).toHaveCount(4);
    await button("Next row").click();
    await expect(sets).toContainText("1 / 2");
    await undo();
    await expect.poll(positions).toEqual(filled);
    await expect(sets).toContainText("1 / 3");

    await undo();
    await expect.poll(positions).toEqual(aligned);
    await undo();
    await expect.poll(positions).toEqual(before);
    await expect(arrange).toBeVisible();
    await redo();
    await expect.poll(positions).toEqual(aligned);
    await button("Hide file sets").click();
    await button("Add").click();
    await expect(page.getByRole("dialog", { name: "Add to canvas" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(button("Show file sets")).toBeVisible();
    await expect(sets).toBeHidden();
    await expect(page.locator(".cv-saving")).toBeEmpty();
    for (const { path, contents } of trip) {
      expect(await readFile(join(workspace.rootPath, path), "utf8")).toBe(contents);
    }
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("line up file sets from Gaps only and find a counterpart outside the filter", async () => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await writeWorkspaceFiles(
      workspace,
      fileSetTrip
        .filter(({ path }) => !path.endsWith(".csv"))
        .map(({ path, contents }) => ({
          path: path === "Posters/Jetty.svg" ? path : "Trip/" + path,
          contents,
        })),
    );
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await openWorkspaceFromFirstRun(page, workspace);
    await button("Start with files").click();
    await page.getByRole("searchbox", { name: "Find files" }).fill("Trip/");
    await button("3 sets by name · 1 gap").click();
    await button("Gaps only").click();
    await button("Pick 1 file").click();
    await button("Start with 1 file").click();
    await cameraStill(page);
    await button("Line up 1 set by name · 1 gap").click();
    await button("Next gap").click();
    await cameraStill(page);
    await button("Place Posters/Jetty.svg").click();
    await expect(page.locator('[data-current-canvas] [data-cv-kind="file"]')).toHaveCount(2);
    await expect(page.getByRole("group", { name: "File sets" })).toContainText("1 / 1");
    await expect(button("Next gap")).toBeHidden();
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
