import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { canvasFolder } from "../src/canvasLayout";
import { waitForVisibleAnimations } from "./helpers/animations";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { LINE_END } from "./helpers/keys";
import {
  cameraStill,
  canvasWidget,
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  placeCanvasFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

test("@canvas-passage pull a block onto paper, follow its section and undo just the placement", async () => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    const path = "Field notes/Harbor #2.md";
    const contents = "## Dusk\n\nLast ferry\n\n## Dusk\n\nBlue lantern\n";
    await writeWorkspaceFiles(workspace, [{ path, contents }]);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await page.getByRole("button", { name: "New canvas", exact: true }).click();
    const canvas = page.locator("[data-current-canvas]");
    const folder = canvasFolder((await canvas.getAttribute("data-current-canvas"))!);
    const card = await placeCanvasFile(page, path);
    const original = card.getByTestId("markdown-editor");
    const line = original.getByText("Blue lantern", { exact: true });
    await expect(line).toBeVisible();
    await cameraStill(page);
    await waitForVisibleAnimations(page);
    await line.hover();
    const handle = original.locator(".dohc-block-affordance.is-visible .dohc-block-handle");
    const box = (await card.boundingBox())!;
    const x = Math.round(box.x + box.width + 40);
    const y = Math.round(box.y + 18);
    await handle.hover();
    await page.mouse.down();
    await page.mouse.move(x, y, { steps: 16 });
    await page.mouse.move(x + 1, y);
    await expect(canvas.locator(".cv-drop")).toContainText("Copy text to new note");
    await page.mouse.up();

    const copy = canvasWidget(page, "Blue lantern");
    const note = copy.getByTestId("markdown-editor");
    await expect(note).toContainText("Blue lantern");
    await expect(note).toBeFocused();
    await expect(note).not.toContainText("Last ferry");
    await expect(line).toBeVisible();
    await cameraStill(page);
    await waitForVisibleAnimations(page);
    const offset = await copy.evaluate((el) => {
      const first = el.parentElement!.querySelector(".cv-card")!.getBoundingClientRect();
      const placed = el.getBoundingClientRect();
      return { x: placed.left - first.right, y: placed.top - first.top };
    });
    expect(Math.abs(offset.x - 41)).toBeLessThan(2);
    expect(Math.abs(offset.y - 18)).toBeLessThan(2);
    const back = note.getByRole("link", { name: "Harbor #2 · Dusk" });
    await back.click({ modifiers: ["ControlOrMeta"] });
    await expect(original.locator("h2").nth(1)).toHaveClass(/dohc-target-flash/);
    await note.getByText("Blue lantern", { exact: true }).click();
    await page.keyboard.press(LINE_END);
    await page.keyboard.type(" at six");
    const saved = () => readFile(join(workspace.rootPath, folder, "Blue lantern.md"), "utf8");
    await expect.poll(saved).toContain("at six");
    await copy.locator(".cv-grip").focus();
    await page.keyboard.press("ControlOrMeta+z");
    await expect(copy).toHaveCount(0);
    expect(await saved()).toContain("at six");
    expect(await readFile(join(workspace.rootPath, path), "utf8")).toBe(contents);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@canvas-passage copy only selected words by drag or keyboard and leave plain drops alone", async () => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await writeWorkspaceFiles(workspace, [{ path: "Trip.md", contents: "Bring a blue lantern\n" }]);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await page.getByRole("button", { name: "New canvas", exact: true }).click();
    const canvas = page.locator("[data-current-canvas]");
    const card = await placeCanvasFile(page, "Trip.md");
    const editor = card.getByTestId("markdown-editor");
    const line = editor.getByText("Bring a blue lantern", { exact: true });
    const select = async (words: string) => {
      await cameraStill(page);
      await line.click();
      await page.keyboard.press(LINE_END);
      for (const _ of words) await page.keyboard.press("Shift+ArrowLeft");
      await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe(words);
    };
    await select("blue lantern");
    const start = await editor.evaluate(() => {
      const box = getSelection()!.getRangeAt(0).getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    });
    const box = (await card.boundingBox())!;
    const x = box.x + box.width + 42;
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(x, start.y, { steps: 12 });
    await page.mouse.move(x + 1, start.y);
    await expect(canvas.locator(".cv-drop")).toContainText("Copy text to new note");
    await page.mouse.up();
    const first = canvasWidget(page, "blue lantern").getByTestId("markdown-editor");
    await expect(first).toBeFocused();
    await expect(first).not.toContainText("Bring");
    await expect(line).toBeVisible();
    await page.getByTestId("workspace-shell-notice").getByRole("button", { name: "Undo" }).click();
    await expect(first).toHaveCount(0);

    // A new drag, even with the same words and editor-like HTML, has no local source.
    const accepted = await canvas.locator(".cv-stage").evaluate((stage) => {
      const dataTransfer = new DataTransfer();
      dataTransfer.setData("text/plain", "blue lantern");
      dataTransfer.setData("text/html", "<p>blue lantern</p>");
      return ["dragover", "drop"].map(
        (type) =>
          !stage.dispatchEvent(
            new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }),
          ),
      );
    });
    expect(accepted).toEqual([false, false]);
    await select("lantern");
    await page.keyboard.press("ControlOrMeta+Shift+c");
    const second = canvasWidget(page, "lantern").getByTestId("markdown-editor");
    await expect(second).toBeFocused();
    await expect(second).not.toContainText("blue");
    await expect(editor).toContainText("Bring a blue lantern");
    await expect(canvas.locator(".cv-card")).toHaveCount(2);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
