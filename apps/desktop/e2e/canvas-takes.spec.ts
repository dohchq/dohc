import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { LINE_END } from "./helpers/keys";
import {
  cameraStill,
  canvasWidget,
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  placeCanvasFile,
  widgetMenu,
  writeWorkspaceFiles,
} from "./helpers/workspace";

test("@canvas-takes copy a live note, compare two versions and keep an editable mix", async () => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await writeWorkspaceFiles(workspace, [
      { path: "Garden.md", contents: "Open the greenhouse.\n\nBring seeds.\n" },
    ]);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await openWorkspaceFromFirstRun(page, workspace);
    await button("New canvas").click();
    const current = await page.locator("[data-current-canvas]").getAttribute("data-current-canvas");
    const read = (title: string) =>
      readFile(join(workspace.rootPath, "canvas-" + current, title + ".md"), "utf8");
    const original = await placeCanvasFile(page, "Garden.md");
    const editor = (name: string) => canvasWidget(page, name).getByTestId("markdown-editor");
    async function append(title: string, line: string, text: string) {
      await editor(title).getByText(line, { exact: true }).click();
      await page.keyboard.press(LINE_END);
      await page.keyboard.type(text);
      await expect(editor(title)).toContainText(line + text);
    }
    await append("Garden", "Bring seeds.", " And gloves.");
    // Don't wait for autosave. The command has to settle the latest words.
    await widgetMenu(original, "Try another version");
    const copy = "Garden · Take 2";
    await expect(editor(copy)).toContainText("And gloves.");
    await expect(editor(copy)).toBeFocused({ timeout: 4000 });
    await cameraStill(page);
    await append(copy, "Open the greenhouse.", " At seven.");
    await append(copy, "Bring seeds. And gloves.", " And a tray.");
    await button("Fit to canvas").click();
    await cameraStill(page);
    for (const card of [original, canvasWidget(page, copy)])
      await card.locator(".cv-grip").click({ modifiers: ["Shift"] });
    await button("Compare").click();
    const dialog = page.getByRole("dialog", { name: "Compare notes" });
    await expect(dialog).toBeVisible();
    await button("Use B for change 1").click();
    await expect(button("Use A for change 2")).toHaveAttribute("aria-pressed", "true");
    await page.screenshot({ path: test.info().outputPath("compare-notes.png") });
    await button("Preview").click();
    await expect(dialog).toContainText("At seven.");
    await expect(dialog).not.toContainText("And a tray.");
    await button("Create new note").click();
    await expect(dialog).toBeHidden();
    const mix = "Garden · Mix";
    await expect(editor(mix)).toContainText("At seven.");
    await expect(editor(mix)).toBeFocused({ timeout: 4000 });
    await append(mix, "Bring seeds. And gloves.", " And lunch.");
    await expect.poll(() => read(mix)).toContain("And lunch.");
    expect(await read(mix)).not.toContain("And a tray.");
    expect(await read(copy)).toContain("And gloves. And a tray.");
    expect(await read(copy)).not.toContain("And lunch.");
    expect(await readFile(join(workspace.rootPath, "Garden.md"), "utf8")).toBe(
      "Open the greenhouse.\n\nBring seeds. And gloves.\n",
    );
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
