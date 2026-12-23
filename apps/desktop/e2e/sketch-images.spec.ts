import { expect, test } from "@playwright/test";
import { launchDesktopApp } from "./helpers/desktopApp";
import {
  dropImage,
  EMPTY_SKETCH,
  pasteImage,
  pickImage,
  pixelsOf,
  savedImages,
  sketchReady,
} from "./helpers/sketch";
import {
  cleanupDesktopWorkspace,
  closeHomeFile,
  createTempWorkspace,
  openHomeFile,
  openWorkspaceFromFirstRun,
  placeCanvasFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

type Desktop = Awaited<ReturnType<typeof launchDesktopApp>>;
const SKETCH = "plan.excalidraw";
const RED = "rgb(220, 30, 40)";
const GREEN = "rgb(20, 160, 70)";
const BLUE = "rgb(30, 80, 210)";
const UNDO = process.platform === "darwin" ? "Meta+z" : "Control+z";
const REDO = process.platform === "darwin" ? "Meta+Shift+z" : "Control+Shift+z";

test("a sketch keeps the images a person chooses, pastes and drops", async () => {
  test.setTimeout(180_000);
  const workspace = await createTempWorkspace();
  let desktop: Desktop | null = null;
  const images = () => savedImages(workspace.rootPath, SKETCH);
  try {
    await writeWorkspaceFiles(workspace, [{ path: SKETCH, contents: EMPTY_SKETCH }]);
    desktop = await launchDesktopApp({ workspace });
    let { page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await page.getByRole("button", { name: "New canvas", exact: true }).click();
    await expect(page.getByRole("button", { name: "Add", exact: true })).toBeVisible();
    let pane = await openHomeFile(page, SKETCH);
    let canvas = await sketchReady(pane);

    await pickImage(page, canvas, {
      name: "red.png",
      colour: RED,
      width: 2880,
      height: 1440,
    });
    await expect.poll(() => pixelsOf(canvas, RED)).toBeGreaterThan(500);
    await expect.poll(async () => (await images()).length).toBe(1);
    const [red] = await images();
    // A PNG's header holds its width and height.
    expect([red!.readUInt32BE(16), red!.readUInt32BE(20)], "scaled down to fit").toEqual([
      1440, 720,
    ]);

    await dropImage(
      page,
      canvas,
      { name: "green.png", colour: GREEN, width: 160, height: 120 },
      { x: 0.55, y: 0.3 },
    );
    await expect.poll(() => pixelsOf(canvas, GREEN)).toBeGreaterThan(500);
    await expect.poll(async () => (await images()).length).toBe(2);

    await pasteImage(
      page,
      canvas,
      { name: "blue.png", colour: BLUE, width: 160, height: 120 },
      { x: 0.75, y: 0.6 },
    );
    await expect.poll(() => pixelsOf(canvas, BLUE)).toBeGreaterThan(500);
    await expect.poll(async () => (await images()).length).toBe(3);

    // Undo takes back the paste alone. Redo brings it back with its picture.
    await page.keyboard.press(UNDO);
    await expect.poll(() => pixelsOf(canvas, BLUE)).toBe(0);
    await expect.poll(async () => (await images()).length).toBe(2);
    await page.keyboard.press(REDO);
    await expect.poll(() => pixelsOf(canvas, BLUE)).toBeGreaterThan(500);
    await expect.poll(async () => (await images()).length).toBe(3);

    await test.step("a file the sketch cannot hold is refused with both sizes", async () => {
      await dropImage(
        page,
        canvas,
        { name: "diagram.svg", bytes: 8 * 1024 * 1024 },
        { x: 0.5, y: 0.7 },
      );
      const refusal = page.getByRole("dialog").filter({ hasText: "This image does not fit." });
      await expect(refusal).toContainText(
        /The sketch would be 10\.\d MB, over the 10 MB a sketch can hold/u,
        { timeout: 30_000 },
      );
      await page.screenshot({ path: test.info().outputPath("refused.png") });
      await page.keyboard.press("Escape");
      await expect(refusal).toHaveCount(0);
      expect(await images()).toHaveLength(3);
    });

    await test.step("a second pane of the sketch shows them", async () => {
      await closeHomeFile(page);
      const placed = await placeCanvasFile(page, SKETCH);
      const widget = await sketchReady(placed);
      for (const colour of [RED, GREEN, BLUE])
        await expect.poll(() => pixelsOf(widget, colour)).toBeGreaterThan(50);
      pane = await openHomeFile(page, SKETCH);
      canvas = await sketchReady(pane);
      await dropImage(
        page,
        canvas,
        { name: "orange.png", colour: "rgb(250, 140, 10)", width: 160, height: 120 },
        { x: 0.45, y: 0.8 },
      );
      await expect.poll(() => pixelsOf(canvas, "rgb(250, 140, 10)")).toBeGreaterThan(50);
      await expect.poll(() => pixelsOf(widget, "rgb(250, 140, 10)")).toBeGreaterThan(50);
      await expect.poll(async () => (await images()).length).toBe(4);
      await page.keyboard.press("Delete");
      await expect.poll(() => pixelsOf(widget, "rgb(250, 140, 10)")).toBe(0);
      await expect.poll(async () => (await images()).length).toBe(3);
    });
    await page.screenshot({ path: test.info().outputPath("images.png") });

    await desktop.close();
    desktop = await launchDesktopApp({ workspace });
    ({ page } = desktop);
    await openWorkspaceFromFirstRun(page, workspace);
    pane = await openHomeFile(page, SKETCH);
    canvas = await sketchReady(pane);
    for (const colour of [RED, GREEN, BLUE])
      await expect.poll(() => pixelsOf(canvas, colour), "after reopening").toBeGreaterThan(50);
    await expect(pane.getByTestId("drawing-asset-hydration-error")).toHaveCount(0);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
