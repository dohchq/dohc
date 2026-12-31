import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { canvasFolder } from "../src/canvasLayout";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { readHistoryMoments } from "./helpers/history";
import { LINE_END } from "./helpers/keys";
import {
  cameraStill,
  canvasWidget,
  cleanupDesktopWorkspace,
  createCanvas,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  placeCanvasFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

test("@canvas-time-lens drag a lost passage from a linked page into its own editable note", async () => {
  test.setTimeout(120_000);
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    const path = "studio/Signal.md";
    const text = (line: string) => "Meet on the north pier.\n\n" + line + "\n";
    const lost = "Bring the blue lantern.";
    const latest = text("Meet the last ferry.");
    await writeWorkspaceFiles(workspace, [{ path, contents: text("Look for the lighthouse.") }]);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const { workspaceId } = await openWorkspaceFromFirstRun(page, workspace);
    const saves = () => readHistoryMoments(page, workspaceId, path);
    await expect.poll(async () => (await saves())?.[0]?.objectId).toBeTruthy();
    // Two independent saves before the live editor opens. The file is
    // outside the canvas folder, so a canvas-prefix lookup would miss it.
    for (const body of [text(lost), latest]) {
      await page.evaluate(
        async ({ workspaceId, path, body }) => {
          const api = window.dohcDesktop!;
          const file = { workspaceId, relativePath: path };
          const read = await api.readWorkspaceText(file);
          if (read.truncated) throw new Error("Unexpected truncated fixture");
          const result = await api.writeWorkspaceText({
            ...file,
            text: body,
            expectedContentHash: read.contentHash,
          });
          if (result.status !== "written") throw new Error(result.status);
        },
        { workspaceId, path, body },
      );
    }
    await expect.poll(async () => (await saves())?.length).toBeGreaterThanOrEqual(3);
    await createCanvas(page);
    const canvasId = (await page
      .locator("[data-current-canvas]")
      .getAttribute("data-current-canvas"))!;
    const original = await placeCanvasFile(page, path);
    await expect(original.getByTestId("markdown-editor")).toContainText("Meet the last ferry.");
    await cameraStill(page);
    const trigger = page.getByRole("button", { name: "Time lens", exact: true });
    const lens = page.getByRole("dialog", { name: "Time lens" });
    await trigger.click();
    const earlier = lens.getByLabel("Earlier text", { exact: true });
    await expect(earlier).toHaveValue(lost);
    await expect(lens.getByLabel("Latest saved text")).toHaveValue("Meet the last ferry.");
    await expect(lens.locator(".cv-time-loupe")).toContainText(lost);
    await expect(lens.getByTestId("markdown-editor")).toHaveCount(0);
    await lens.getByRole("slider").press("ArrowLeft");
    await expect(earlier).toHaveValue("Look for the lighthouse.");
    await lens.locator(".cv-time-loupe").hover({ force: true });
    await page.mouse.wheel(0, 100);
    await expect(earlier).toHaveValue(lost);
    await page.keyboard.press("Escape");
    await expect(lens).toBeHidden();
    await expect(trigger).toBeFocused();
    await trigger.click();
    await expect(earlier).toHaveValue(lost);
    await page.screenshot({ path: test.info().outputPath("time-lens.png") });

    await earlier.press(LINE_END);
    await earlier.press("ArrowLeft");
    for (let i = 0; i < "blue lantern".length; i++) await earlier.press("Shift+ArrowLeft");
    await expect(lens.getByRole("button", { name: "Recover selection as note" })).toBeEnabled();
    await earlier.press("Backspace");
    await expect(earlier).toHaveValue(lost);
    const pull = lens.locator(".cv-time-grip");
    const dock = await lens.locator(".cv-time-desk").boundingBox();
    const field = await lens.locator(".cv-time-field").boundingBox();
    if (!dock || !field) throw new Error("Missing time lens controls");
    await pull.hover();
    await page.mouse.down();
    await page.mouse.move(dock.x < field.width / 2 ? field.width - 60 : 60, 80, { steps: 12 });
    await expect(lens.getByText("Release for a new note")).toBeVisible();
    await page.mouse.up();
    await expect(lens).toBeHidden();
    const note = canvasWidget(page, "Recovered Signal").getByTestId("markdown-editor");
    await expect(note).toContainText("blue lantern");
    await expect(note).not.toContainText("Bring the");
    await expect(note).toBeFocused({ timeout: 4000 });
    await page.keyboard.press(LINE_END);
    await page.keyboard.type(" Keep this.");
    const notePath = join(workspace.rootPath, canvasFolder(canvasId), "Recovered Signal.md");
    await expect.poll(() => readFile(notePath, "utf8")).toContain("Keep this.");
    expect(await readFile(notePath, "utf8")).not.toContain("Meet on the north pier.");
    expect(await readFile(join(workspace.rootPath, path), "utf8")).toBe(latest);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
