import { expect, test, type Locator } from "@playwright/test";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  placeCanvasFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

// Where a widget sits on the canvas, whatever the pan and zoom.
const placed = (widget: Locator) =>
  widget.evaluate((element: HTMLElement) => {
    const at = new DOMMatrix(element.style.transform);
    return {
      x: at.e,
      y: at.f,
      width: parseFloat(element.style.width),
      height: parseFloat(element.style.height),
    };
  });

test("@canvas-feel a dragged widget lines up one gap beside its neighbor, except with the modifier", async () => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await writeWorkspaceFiles(workspace, [
      { path: "Garden.md", contents: "# Garden plan\n" },
      { path: "Shed.md", contents: "# Shed plan\n" },
    ]);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await page.getByRole("button", { name: "New canvas", exact: true }).click();
    const garden = await placeCanvasFile(page, "Garden.md");
    const shed = await placeCanvasFile(page, "Shed.md");
    await page.getByRole("button", { name: "Fit to canvas", exact: true }).click();
    const modifier = process.platform === "darwin" ? "Meta" : "Control";
    const guides = page.locator("[data-current-canvas] [data-cv-guide]:not([hidden])");
    // Drag Shed until it is `off` screen pixels past one gap below Garden, level with its left edge.
    const drag = async (off: number, during: () => Promise<void>) => {
      const anchor = await placed(garden);
      const from = await placed(shed);
      const zoom = (await garden.boundingBox())!.width / anchor.width;
      const grip = (await shed.locator(".cv-grip").boundingBox())!;
      const x = grip.x + grip.width / 2;
      const y = grip.y + grip.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(
        x + (anchor.x - from.x) * zoom + off,
        y + (anchor.y + anchor.height + 20 - from.y) * zoom + off,
        { steps: 12 },
      );
      await during();
      await page.mouse.up();
      await expect(guides).toHaveCount(0);
      const to = await placed(shed);
      return { x: to.x - anchor.x, y: to.y - anchor.y - anchor.height, zoom };
    };
    const snapped = await drag(5, () => expect(guides).toHaveCount(2));
    expect(snapped.x).toBeCloseTo(0, 3);
    expect(snapped.y).toBeCloseTo(20, 3);
    await page.keyboard.down(modifier);
    const exact = await drag(5, () => expect(guides).toHaveCount(0));
    await page.keyboard.up(modifier);
    expect(exact.x * exact.zoom).toBeCloseTo(5, 0);
    expect((exact.y - 20) * exact.zoom).toBeCloseTo(5, 0);
    // A click moves nothing, however close the neighbor is.
    const before = await placed(shed);
    await shed.locator(".cv-grip").click();
    expect(await placed(shed)).toEqual(before);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
